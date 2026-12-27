import { describe, expect, test } from 'bun:test'

import {
  cleanAnnotation,
  cleanFoundTitle,
  cleanPublisher,
  looksTransliterated,
} from './clean'

/**
 * Чистка того, что приехало со страниц магазинов и из каталогов.
 *
 * Модуль чистый, базы и сети ему не нужно. Раньше эти проверки жили в
 * `aiRecognize.test.ts` и доезжали туда через реэкспорт — ради четырёх функций
 * поднимались временная база, подставной SMTP и подставная модель.
 */

describe('название с витрины магазина', () => {
  test('магазинный мусор снимается', () => {
    expect(cleanFoundTitle('Читаем, пишем, говорим по-японски.')).toBe(
      'Читаем, пишем, говорим по-японски',
    )
    expect(cleanFoundTitle('Взгляд назад (мягкая обложка)')).toBe(
      'Взгляд назад',
    )
    expect(cleanFoundTitle('Книга (ISBN 978-5-04-117324-9)')).toBe('Книга')
    expect(cleanFoundTitle('Тайна (твёрдый переплёт).')).toBe('Тайна')
  })

  test('честные скобки и многоточие не трогаются', () => {
    expect(cleanFoundTitle('Пикник на обочине (сборник)')).toBe(
      'Пикник на обочине (сборник)',
    )
    expect(cleanFoundTitle('А зори здесь тихие...')).toBe(
      'А зори здесь тихие...',
    )
  })
})

describe('издательство', () => {
  test('кавычки и форма собственности снимаются', () => {
    expect(cleanPublisher('"Манн, Иванов и Фербер"')).toBe(
      'Манн, Иванов и Фербер',
    )
    expect(cleanPublisher('«Азбука»')).toBe('Азбука')
    expect(cleanPublisher('ООО Эксмо')).toBe('Эксмо')
  })

  test('нормальное название не портится', () => {
    expect(cleanPublisher('Альпина нон-фикшн')).toBe('Альпина нон-фикшн')
    expect(cleanPublisher(null)).toBeNull()
    expect(cleanPublisher('  ')).toBeNull()
  })
})

describe('аннотация со страницы', () => {
  test('карточка товара за аннотацию не сходит', () => {
    expect(
      cleanAnnotation(
        'Купить книгу «Дети-билингвы» в интернет-магазине, цена 790 ₽, доставка по России за 2 дня, отзывы покупателей.',
      ),
    ).toBeNull()
    // слишком короткое — это подпись, а не описание
    expect(cleanAnnotation('Книга о детях.')).toBeNull()
    const real =
      'Барбара Абделила-Боэр рассказывает, как растить ребёнка в двух языках: ' +
      'что происходит с речью в первые годы, почему дети отказываются говорить ' +
      'на «домашнем» языке и что делать родителям.'
    expect(cleanAnnotation(real)).toBe(real)
  })
})

describe('транслит из каталога', () => {
  test('латиница у постсоветского номера — транслит, у зарубежного — нет', () => {
    // как Google Books записывает русские издания
    expect(
      looksTransliterated('9789859051586', 'Deti-bilingvy', 'Barbara'),
    ).toBe(true)
    expect(looksTransliterated('9785171636951', 'Iskusstvo voyny', null)).toBe(
      true,
    )
    // кириллица в любом поле — уже не транслит
    expect(looksTransliterated('9785171636951', 'Дети-билингвы', null)).toBe(
      false,
    )
    // настоящее английское издание не трогаем
    expect(looksTransliterated('9780262033848', 'Introduction', 'Cormen')).toBe(
      false,
    )
  })
})
