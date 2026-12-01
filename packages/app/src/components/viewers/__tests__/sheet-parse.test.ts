import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { parseDelimitedText, parseWorkbook, SHEET_PREVIEW_MAX_ROWS } from '../SheetViewer'

describe('sheet preview parsing', () => {
  it('keeps CSV cells as typed', async () => {
    const [sheet] = await parseDelimitedText('编号,名称\n00123,"a, b"\n1/2,x\n', 'a.csv')
    expect(sheet.rows).toEqual([
      ['编号', '名称'],
      ['00123', 'a, b'],
      ['1/2', 'x'],
    ])
    expect(sheet.truncated).toBe(false)
  })

  it('splits TSV on tabs', async () => {
    const [sheet] = await parseDelimitedText('a\tb,c\n1\t2\n', 'a.tsv')
    expect(sheet.rows[0]).toEqual(['a', 'b,c'])
  })

  it('reads every sheet of a workbook and marks long ones truncated', async () => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['h'], [1], [2]]), '汇总')
    const long = Array.from({ length: SHEET_PREVIEW_MAX_ROWS + 50 }, (_, i) => [i])
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(long), 'Long')
    const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer

    const sheets = await parseWorkbook(bytes)
    expect(sheets.map((s) => s.name)).toEqual(['汇总', 'Long'])
    expect(sheets[0].rows).toEqual([['h'], ['1'], ['2']])
    expect(sheets[1].rows).toHaveLength(SHEET_PREVIEW_MAX_ROWS)
    expect(sheets[1].truncated).toBe(true)
  })
})
