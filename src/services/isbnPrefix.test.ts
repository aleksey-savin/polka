import { describe, expect, test } from 'bun:test'

import { isbnOrigin } from './isbnPrefix'

/**
 * Издательство и страна по префиксу номера — арифметика, а не гипотеза.
 * Для книг 90-х это часто единственное достоверное, что известно до всякого
 * поиска, поэтому проверяем отдельно от разбора нераспознанных.
 */

describe('издательство из номера', () => {
  test('узнаётся по префиксу, без всяких запросов', () => {
    expect(isbnOrigin('978-5-17-163695-1').publisher).toBe('АСТ')
    expect(isbnOrigin('9785389215564').publisher).toBe('Азбука-Аттикус')
    expect(isbnOrigin('5-7027-0234-6').publisher).toBe('Лексика')
  })

  test('незнакомый префикс не выдумывается', () => {
    const origin = isbnOrigin('978-5-99999-999-9')
    expect(origin.publisher).toBeNull()
    expect(origin.country).toBe('Россия')
  })

  test('иностранный номер не трогаем', () => {
    expect(isbnOrigin('978-0-14-118776-1').publisher).toBeNull()
    expect(isbnOrigin('').publisher).toBeNull()
  })
})
