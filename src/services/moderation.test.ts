import '@/testEnv'

import { describe, expect, test } from 'bun:test'

const { db } = await import('@/db')
const { user } = await import('@/db/schema/auth')
const { moderationItem } = await import('@/db/schema/moderation')
const { userAccount } = await import('@/db/schema/moderation')
const { share } = await import('@/db/schema/circulation')
const { asc, eq } = await import('drizzle-orm')
const { createLibrary } = await import('./libraries')
const { createShelf } = await import('./shelves')
const { createBook } = await import('./books')
const { createShare } = await import('./shares')
const {
  accountOf,
  enqueue,
  ensureFirstAdmin,
  listLog,
  listQueue,
  approveItem,
  queueCounts,
  saveDraft,
  undoDecision,
  listUsers,
  report,
  resolve,
  setBlocked,
  setPublishBan,
  setRole,
} = await import('./moderation')

async function makeUser(id: string, name: string, createdAt: Date) {
  await db.insert(user).values({
    id,
    name,
    email: `${id}@test.local`,
    emailVerified: false,
    createdAt,
    updatedAt: createdAt,
  })
}

// Порядок регистрации важен: админом становится первый. Даты в прошлом — чтобы
// эти трое были самыми ранними в общей базе прогона (остальные файлы заводят
// пользователей текущим временем).
await makeUser('u-first', 'Алексей', new Date('2026-01-01'))
await makeUser('u-second', 'Оля', new Date('2026-02-01'))
await makeUser('u-third', 'Пётр', new Date('2026-03-01'))

// Актёр остальных проверок. Раньше админку выдавал первый тест — и весь файл
// зависел от того, что он отработал и что его правки никто не откатил.
await db.insert(userAccount).values({ userId: 'u-first', role: 'admin' })

describe('роли', () => {
  test('первый зарегистрированный становится админом', async () => {
    // `ensureFirstAdmin` смотрит на всю базу: молчит, если админ уже есть, и
    // выбирает самого раннего пользователя. База у прогона одна (см.
    // `@/testEnv`), поэтому таблицу ролей снимаем целиком — и возвращаем как
    // было, чтобы соседние файлы не потеряли своих админов.
    const snapshot = await db.select().from(userAccount)
    // если проверка вдруг сломается, пусть скажет почему, а не «роль не та»
    const [earliest] = await db
      .select({ id: user.id })
      .from(user)
      .orderBy(asc(user.createdAt))
      .limit(1)
    expect(earliest?.id).toBe('u-first')

    try {
      await db.delete(userAccount)
      await ensureFirstAdmin()
      expect((await accountOf('u-first')).role).toBe('admin')
      expect((await accountOf('u-second')).role).toBe('user')

      // повторный прогон ничего не переназначает
      await setRole('u-first', 'u-second', 'admin')
      await ensureFirstAdmin()
      expect((await accountOf('u-second')).role).toBe('admin')
    } finally {
      await db.delete(userAccount)
      if (snapshot.length > 0) await db.insert(userAccount).values(snapshot)
    }
  })

  test('обычный пользователь не лезет в очередь', async () => {
    await expect(listQueue('u-third', 'pending')).rejects.toThrow(
      'Нужны права модератора',
    )
    await expect(listUsers('u-third')).rejects.toThrow('Нужны права админа')
  })

  test('админ не может разжаловать сам себя', async () => {
    await expect(setRole('u-first', 'u-first', 'user')).rejects.toThrow(
      'Нельзя снять админку с самого себя',
    )
  })
})

describe('очередь и санкции', () => {
  test('жалоба поднимает объект и снятие гасит ссылку', async () => {
    const library = await createLibrary('u-third', { name: 'Дом' })
    const shelf = await createShelf('u-third', {
      libraryId: library.id,
      name: 'Полка',
    })
    await createBook('u-third', {
      title: 'Книга',
      libraryId: library.id,
      shelfId: shelf.id,
    })
    // публикация не ждёт модерации — ссылка работает сразу
    const { token } = await createShare('u-third', {
      scope: 'shelf',
      shelfId: shelf.id,
    })
    const [row] = await db
      .select({ id: share.id })
      .from(share)
      .where(eq(share.token, token))
    const shareId = row!.id

    const pending = await listQueue('u-first', 'pending')
    expect(pending.rows.map((i) => i.targetId)).toContain(shareId)

    await report('share', shareId, 'Реклама и спам', 'ссылка на казино', null)
    const reported = await listQueue('u-first', 'reported')
    const item = reported.rows.find((i) => i.targetId === shareId)
    expect(item?.reportCount).toBe(1)
    expect(item?.reports[0]?.reason).toBe('Реклама и спам')

    // снятие без причины не проходит
    await expect(
      resolve('u-first', item!.id, 'removed', '   '),
    ).rejects.toThrow('Укажите причину')

    await resolve('u-first', item!.id, 'removed', 'Реклама и спам')
    const [after] = await db
      .select({ revokedAt: share.revokedAt })
      .from(share)
      .where(eq(share.id, shareId))
    expect(after?.revokedAt).not.toBeNull()
  })

  test('запрет публикации не даёт создать ссылку', async () => {
    const library = await createLibrary('u-third', { name: 'Дача' })
    await setPublishBan('u-first', 'u-third', true, 'повторная реклама')

    await expect(
      createShare('u-third', { scope: 'library', libraryId: library.id }),
    ).rejects.toThrow('Публикация запрещена: повторная реклама')

    await setPublishBan('u-first', 'u-third', false, null)
    const { token } = await createShare('u-third', {
      scope: 'library',
      libraryId: library.id,
    })
    expect(token).toBeTruthy()
  })

  test('блокировка видна в аккаунте и не применима к себе', async () => {
    await setBlocked('u-first', 'u-third', true, 'нарушения')
    const account = await accountOf('u-third')
    expect(account).toMatchObject({ blocked: true, blockedReason: 'нарушения' })

    await expect(setBlocked('u-first', 'u-first', true, 'ой')).rejects.toThrow(
      'Нельзя заблокировать самого себя',
    )
    await setBlocked('u-first', 'u-third', false, null)
  })

  test('разобранное не возвращается в очередь само, но возвращается по жалобе', async () => {
    await enqueue('ref_work', 'work-1', 'u-third')
    const item = (await listQueue('u-first', 'pending')).rows.find(
      (i) => i.targetId === 'work-1',
    )
    expect(item).toBeDefined()

    await resolve('u-first', item!.id, 'ok', null)
    // повторная постановка в очередь решение не отменяет
    await enqueue('ref_work', 'work-1', 'u-third')
    const stillResolved = await listQueue('u-first', 'resolved')
    expect(stillResolved.rows.some((i) => i.id === item!.id)).toBe(true)

    // а вот жалоба возвращает объект модератору
    await report('ref_work', 'work-1', 'Порнография', null, null)
    const reported = await listQueue('u-first', 'reported')
    expect(reported.rows.some((i) => i.id === item!.id)).toBe(true)
  })
})

describe('пагинация очереди', () => {
  test('страницы не пересекаются, счётчики считаются отдельно', async () => {
    // 25 записей — больше страницы (20)
    for (let i = 0; i < 25; i++) {
      await enqueue('ref_work', `page-work-${i}`, 'u-third')
    }
    const first = await listQueue('u-first', 'pending')
    expect(first.rows.length).toBe(20)
    expect(first.cursor).not.toBeNull()

    const second = await listQueue('u-first', 'pending', first.cursor)
    expect(second.rows.length).toBeGreaterThan(0)
    // одна и та же запись не приходит дважды
    const ids = new Set([
      ...first.rows.map((r) => r.id),
      ...second.rows.map((r) => r.id),
    ])
    expect(ids.size).toBe(first.rows.length + second.rows.length)

    const counts = await queueCounts('u-first')
    expect(counts.pending).toBeGreaterThanOrEqual(25)
    // счётчик не равен размеру страницы — именно этого раньше не хватало
    expect(counts.pending).toBeGreaterThan(first.rows.length)
  })

  test('журнал тоже страницами', async () => {
    const page = await listLog('u-first')
    expect(Array.isArray(page.rows)).toBe(true)
    expect(page.rows.length).toBeLessThanOrEqual(20)
  })
})

describe('решения обратимы, правки — в копию', () => {
  test('одобрение с публикацией и отмена: копия уходит из эталона', async () => {
    const { refBook } = await import('@/db/schema/catalog')
    const [ref] = await db
      .insert(refBook)
      .values({
        source: 'fantlab',
        sourceRef: 'mod-ref-1',
        isbn13: '9785040000019',
        title: 'Оригинал владельца',
        titleNorm: 'оригинал владельца',
        authors: 'Автор',
      })
      .returning({ id: refBook.id })

    await enqueue('ref_book', ref!.id, 'u-third', true)
    const [item] = await db
      .select()
      .from(moderationItem)
      .where(eq(moderationItem.targetId, ref!.id))
    expect(item!.fromAi).toBe(true)

    // правка идёт в копию: оригинал не меняется
    await saveDraft('u-first', item!.id, {
      title: 'Копия для эталона',
      authors: 'Автор',
      publisher: 'Издательство',
      year: 2020,
      pages: null,
      language: 'ru',
      seriesName: null,
      annotation: null,
      coverUrl: null,
    })
    const [untouched] = await db
      .select()
      .from(refBook)
      .where(eq(refBook.id, ref!.id))
    expect(untouched?.title).toBe('Оригинал владельца')

    await approveItem('u-first', item!.id, true)
    const published = await db
      .select()
      .from(refBook)
      .where(eq(refBook.title, 'Копия для эталона'))
    expect(published.length).toBe(1)

    await undoDecision('u-first', item!.id)
    const gone = await db
      .select()
      .from(refBook)
      .where(eq(refBook.title, 'Копия для эталона'))
    expect(gone.length).toBe(0)
    // запись снова в очереди
    const [back] = await db
      .select()
      .from(moderationItem)
      .where(eq(moderationItem.id, item!.id))
    expect(back?.status).toBe('pending')
  })

  test('снятая ссылка после отмены снова работает', async () => {
    const lib = await createLibrary('u-third', { name: 'Для ссылки' })
    const { token } = await createShare('u-third', {
      scope: 'library',
      libraryId: lib.id,
    })
    const [row] = await db
      .select({ id: share.id })
      .from(share)
      .where(eq(share.token, token))

    const [item] = await db
      .select()
      .from(moderationItem)
      .where(eq(moderationItem.targetId, row!.id))
    await resolve('u-first', item!.id, 'removed', 'спам')
    const [revoked] = await db.select().from(share).where(eq(share.id, row!.id))
    expect(revoked?.revokedAt).not.toBeNull()

    await undoDecision('u-first', item!.id)
    const [restored] = await db
      .select()
      .from(share)
      .where(eq(share.id, row!.id))
    expect(restored?.revokedAt).toBeNull()
  })
})

describe('журнал', () => {
  test('решение пишется с названием объекта и подробностями', async () => {
    const { refBook } = await import('@/db/schema/catalog')
    const [ref] = await db
      .insert(refBook)
      .values({
        source: 'fantlab',
        sourceRef: 'log-ref-1',
        title: 'Книга для журнала',
        titleNorm: 'книга для журнала',
        authors: 'Автор',
      })
      .returning({ id: refBook.id })
    await enqueue('ref_book', ref!.id, 'u-third')
    const [item] = await db
      .select()
      .from(moderationItem)
      .where(eq(moderationItem.targetId, ref!.id))

    await saveDraft('u-first', item!.id, {
      title: 'Поправленное название',
      authors: 'Автор',
      publisher: null,
      year: null,
      pages: null,
      language: 'ru',
      seriesName: null,
      annotation: null,
      coverUrl: null,
    })
    const page = await listLog('u-first')
    // журнал общий: ищем именно своё событие, а не первое попавшееся
    const edit = page.rows.find(
      (r) => r.action === 'draft-edit' && r.targetId === ref!.id,
    )
    expect(edit?.targetTitle).toBe('Книга для журнала')
    // видно, что именно изменилось — иначе строка бесполезна
    expect(edit?.details).toContain('Поправленное название')
    expect(edit?.targetId).toBe(ref!.id)
  })
})

describe('полное издание в эталоне', () => {
  test('в эталон уходят все поля, а не четыре', async () => {
    const { refBook } = await import('@/db/schema/catalog')
    const [ref] = await db
      .insert(refBook)
      .values({
        source: 'fantlab',
        sourceRef: 'full-ref-1',
        isbn13: '9785900000022',
        title: 'Куцая запись',
        titleNorm: 'куцая запись',
        authors: 'Автор',
      })
      .returning({ id: refBook.id })
    await enqueue('ref_book', ref!.id, 'u-third')
    const [item] = await db
      .select()
      .from(moderationItem)
      .where(eq(moderationItem.targetId, ref!.id))

    await saveDraft('u-first', item!.id, {
      title: 'Дети-билингвы',
      authors: 'Абделила-Боэр Барбара',
      publisher: 'Дискурс',
      year: 2020,
      pages: 256,
      language: 'ru',
      seriesName: 'Наше будущее',
      annotation: 'О детях, растущих в двуязычной среде, и о двух языках.',
      coverUrl: null,
    })
    await approveItem('u-first', item!.id, true)

    const [published] = await db
      .select()
      .from(refBook)
      .where(eq(refBook.sourceRef, `moderated:${item!.id}`))
    expect(published?.annotation).toContain('двуязычной')
    expect(published?.seriesName).toBe('Наше будущее')
    expect(published?.pages).toBe(256)
    // сумма посчитана: по ней книги поймут, что эталон дополнен
    expect(published?.checksum).toHaveLength(16)
  })

  test('книги с этим номером получают ссылку на новую запись', async () => {
    const { refBook } = await import('@/db/schema/catalog')
    const { book } = await import('@/db/schema/catalog')

    const isbn = '9785900000039'
    const lib = await createLibrary('u-first', { name: 'Дом модератора' })
    const shelfRow = await createShelf('u-first', {
      libraryId: lib.id,
      name: 'Полка',
    })
    // книга сохранена до модерации — эталона тогда не было
    const own = await createBook('u-first', {
      title: 'Неполная',
      authors: '',
      isbn13: isbn,
      libraryId: lib.id,
      shelfId: shelfRow.id,
    })

    const [ref] = await db
      .insert(refBook)
      .values({
        source: 'google',
        sourceRef: 'link-ref-1',
        isbn13: isbn,
        title: 'Neplnaya',
        titleNorm: 'neplnaya',
        authors: '',
      })
      .returning({ id: refBook.id })
    await enqueue('ref_book', ref!.id, 'u-third')
    const [item] = await db
      .select()
      .from(moderationItem)
      .where(eq(moderationItem.targetId, ref!.id))
    await saveDraft('u-first', item!.id, {
      title: 'Полная книга',
      authors: 'Автор',
      publisher: 'Издательство',
      year: 2021,
      pages: 300,
      language: 'ru',
      seriesName: null,
      annotation: 'Описание книги достаточной длины для проверки.',
      coverUrl: null,
    })
    await approveItem('u-first', item!.id, true)

    const [row] = await db.select().from(book).where(eq(book.id, own.id))
    expect(row?.refBookId).not.toBeNull()
  })
})

// Порядок и включённость источников проверяются в `find/chain.test.ts`: это
// цепочка поиска, а не модерация. Здесь блок жил с M30 и вдобавок оставлял
// перестановки в общей на весь прогон таблице `book_source`.
