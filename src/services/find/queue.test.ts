import '@/testEnv'

import { beforeEach, describe, expect, test } from 'bun:test'

import type { SourceAdapter, SourceKey } from './types'

const { db } = await import('@/db')
const { user } = await import('@/db/schema/auth')
const { book, findTask } = await import('@/db/schema/catalog')
const { eq } = await import('drizzle-orm')
const { createLibrary } = await import('@/services/libraries')
const { createShelf } = await import('@/services/shelves')
const { createBook } = await import('@/services/books')
const { MAX_ATTEMPTS, enqueueFind, runNextFind } = await import('./queue')

const ME = 'queue-user'
await db.insert(user).values({
  id: ME,
  name: 'Хозяин',
  email: 'queue@test.local',
  emailVerified: false,
  createdAt: new Date(),
  updatedAt: new Date(),
})
const lib = await createLibrary(ME, { name: 'Дом' })
const shelfRow = await createShelf(ME, { libraryId: lib.id, name: 'Полка' })

const ISBN = '9785171636951'

const stub = (key: SourceKey, title?: string): SourceAdapter => ({
  key,
  paid: key === 'web' || key === 'neuro',
  timeoutMs: 500,
  probe: async () =>
    title
      ? [
          {
            key,
            variantKey: key,
            draft: { title },
            proof: null,
            refBookId: null,
            workId: null,
            covers: [],
            weak: false,
          },
        ]
      : [],
})

const ADAPTERS: Partial<Record<SourceKey, SourceAdapter>> = {
  reference: stub('reference'),
  fantlab: stub('fantlab'),
  google: stub('google'),
  openlibrary: stub('openlibrary'),
  web: stub('web', 'Зона'),
  neuro: stub('neuro'),
}

/** Реестр, у которого первая же ступень бросает. */
const brokenSource = (): Partial<Record<SourceKey, SourceAdapter>> => ({
  ...ADAPTERS,
  reference: {
    key: 'reference',
    paid: false,
    timeoutMs: 500,
    probe: () => {
      throw new Error('всё сломалось')
    },
  },
})

const makeBook = async () => {
  const created = await createBook(ME, {
    title: ISBN,
    authors: '',
    isbn13: ISBN,
    libraryId: lib.id,
    shelfId: shelfRow.id,
  })
  await db
    .update(book)
    .set({ unrecognized: true })
    .where(eq(book.id, created.id))
  return created
}

// База у прогона одна (см. `@/testEnv`) — чистим только свои задачи
beforeEach(async () => {
  await db.delete(findTask).where(eq(findTask.userId, ME))
})

describe('очередь доигровки', () => {
  test('задача ставится один раз на книгу', async () => {
    const created = await makeBook()
    await enqueueFind(created.id, ME, ISBN)
    await enqueueFind(created.id, ME, ISBN)
    const rows = await db
      .select()
      .from(findTask)
      .where(eq(findTask.bookId, created.id))
    expect(rows).toHaveLength(1)
  })

  test('выполненная задача дописывает карточку и закрывается', async () => {
    const created = await makeBook()
    await enqueueFind(created.id, ME, ISBN)
    await runNextFind({ adapters: ADAPTERS, force: true })

    const [row] = await db.select().from(book).where(eq(book.id, created.id))
    expect(row?.title).toBe('Зона')
    expect(row?.unrecognized).toBe(false)

    const [task] = await db
      .select()
      .from(findTask)
      .where(eq(findTask.bookId, created.id))
    expect(task?.status).toBe('done')
    expect(task?.doneAt).not.toBeNull()
  })

  test('пустая очередь не падает', async () => {
    await expect(runNextFind({ adapters: ADAPTERS })).resolves.toBeUndefined()
  })

  test('упавший источник задачу не срывает: цепочка доигрывает без него', async () => {
    const created = await makeBook()
    await enqueueFind(created.id, ME, ISBN)
    await runNextFind({ adapters: brokenSource(), force: true })

    const [task] = await db
      .select()
      .from(findTask)
      .where(eq(findTask.bookId, created.id))
    // отказ ступени ловит `safely` — до catch воркера дело не доходит,
    // и карточку дописывает следующий источник
    expect(task?.status).toBe('done')
    const [row] = await db.select().from(book).where(eq(book.id, created.id))
    expect(row?.title).toBe('Зона')
  })

  test('сорванная задача помечается и ждёт повтора, а не роняет воркер', async () => {
    // до catch воркера доходит то, что мимо `safely`: например негодный номер
    const created = await makeBook()
    await enqueueFind(created.id, ME, 'не-исбн')
    await expect(
      runNextFind({ adapters: ADAPTERS, force: true }),
    ).resolves.toBeUndefined()

    const [task] = await db
      .select()
      .from(findTask)
      .where(eq(findTask.bookId, created.id))
    // не «done» и не тишина: попытка засчитана, причина записана, задача
    // осталась в очереди — иначе книга молча выпала бы из доигровки
    expect(task?.status).toBe('pending')
    expect(task?.attempts).toBe(1)
    expect(task?.error).toMatch(/ISBN/i)
  })

  test('после последней попытки задача уходит в failed', async () => {
    const created = await makeBook()
    await enqueueFind(created.id, ME, 'не-исбн')
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await runNextFind({ adapters: ADAPTERS, force: true })
    }
    const [task] = await db
      .select()
      .from(findTask)
      .where(eq(findTask.bookId, created.id))
    expect(task?.attempts).toBe(MAX_ATTEMPTS)
    // очередь не крутит безнадёжную задачу вечно
    expect(task?.status).toBe('failed')
  })
})
