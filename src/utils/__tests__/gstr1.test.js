import { describe, it, expect } from 'vitest'
import { buildGstr1, gstDate, uqcOf, placeOfSupply, B2CL_LIMIT, gstr1WorkbookXML, GSTR1_HEADERS } from '../gstr1'

const seller = { gstin: '29AAAAA0000A1Z5', state_code: '29' }
const line = (rate, taxable, extra = {}) => ({ hsn_code: '6109', qty: 10, unit: 'Nos', gst_rate: rate, taxable_amount: taxable,
  cgst_amount: taxable * rate / 200, sgst_amount: taxable * rate / 200, igst_amount: 0, total_amount: taxable * (1 + rate / 100), ...extra })

describe('gstr1', () => {
  it('formats dates the way the offline tool wants', () => {
    expect(gstDate('2026-11-20')).toBe('20-Nov-26')
  })
  it('maps units, SAC gets NA', () => {
    expect(uqcOf('Kg', '5208')).toBe('KGS')
    expect(uqcOf('Nos', '998719')).toBe('NA')
    expect(uqcOf('weird', '5208')).toBe('OTH')
  })
  it('place of supply uses state code + name', () => {
    expect(placeOfSupply('29')).toBe('29-Karnataka')
  })

  it('splits B2B per rate, B2CL above limit inter-state, B2CS otherwise', () => {
    const invoices = [
      { invoice_no: 'KV/26-27/0001', invoice_date: '2026-11-01', total_amount: 1155, status: 'submitted', is_interstate: false,
        buyer: { name: 'Reg Buyer', gstin: '29BBBBB0000B1Z5', state_code: '29' }, lines: [line(5, 500), line(12, 500)] },
      { invoice_no: 'KV/26-27/0002', invoice_date: '2026-11-02', total_amount: B2CL_LIMIT + 5000, status: 'paid', is_interstate: true,
        buyer: { name: 'Big Retail', gstin: '', state_code: '27' }, lines: [line(5, B2CL_LIMIT)] },
      { invoice_no: 'KV/26-27/0003', invoice_date: '2026-11-03', total_amount: 1050, status: 'submitted', is_interstate: false,
        buyer: { name: 'Walk-in', state_code: '29' }, lines: [line(5, 1000)] },
      { invoice_no: 'KV/26-27/0004', invoice_date: '2026-11-03', total_amount: 1050, status: 'submitted', is_interstate: false,
        buyer: { name: 'Walk-in 2', state_code: '29' }, lines: [line(5, 1000)] },
      { invoice_no: 'KV/26-27/0005', invoice_date: '2026-11-04', total_amount: 999, status: 'cancelled', buyer: {}, lines: [line(5, 999)] },
      { invoice_no: 'KV/26-27/0006', invoice_date: '2026-11-04', total_amount: 999, status: 'draft', buyer: {}, lines: [line(5, 999)] },
    ]
    const notes = [
      { note_no: 'CN/1', note_date: '2026-11-10', note_type: 'credit_note', total_amount: 105, status: 'submitted',
        receiver: { name: 'Reg Buyer', gstin: '29BBBBB0000B1Z5' }, lines: [line(5, 100)] },
      { note_no: 'CN/2', note_date: '2026-11-11', note_type: 'credit_note', total_amount: 105, status: 'submitted', receiver: { name: 'x' }, lines: [line(5, 100)] },
    ]
    const g = buildGstr1({ seller, invoices, notes })
    expect(g.b2b).toHaveLength(2)
    expect(g.b2b.map(r => r.Rate)).toEqual([5, 12])
    expect(g.b2b[0]['Place Of Supply']).toBe('29-Karnataka')
    expect(g.b2cl).toHaveLength(1)
    expect(g.b2cl[0]['Place Of Supply']).toBe('27-Maharashtra')
    expect(g.b2cs).toHaveLength(1)
    expect(g.b2cs[0]['Taxable Value']).toBe(2000)
    expect(g.cdnr).toHaveLength(1)
    expect(g.cdnr[0]['Note Type']).toBe('C')
    expect(g.skipped).toHaveLength(1)
    expect(g.hsnB2b).toHaveLength(2) // same HSN, two rates → two rows
    expect(g.hsnB2b[0]['Total Quantity']).toBe(10)
    expect(g.hsnB2c[0]['Taxable Value']).toBe(B2CL_LIMIT + 2000)
    // docs: 5 non-draft invoices in one series, 1 cancelled; plus the credit notes
    expect(g.docs[0]).toMatchObject({ 'Sr. No. From': 'KV/26-27/0001', 'Sr. No. To': 'KV/26-27/0005', 'Total Number': 5, 'Cancelled': 1 })
    expect(g.docs.find(d => d['Nature of Document'] === 'Credit Note')['Total Number']).toBe(2)
  })

  it('workbook has every sheet even when empty', () => {
    const xml = gstr1WorkbookXML(buildGstr1({ seller, invoices: [], notes: [] }), GSTR1_HEADERS)
    for (const s of ['b2b', 'b2cl', 'b2cs', 'cdnr', 'hsn(b2b)', 'hsn(b2c)', 'docs']) expect(xml).toContain(`ss:Name="${s}"`)
    expect(xml).toContain('GSTIN/UIN of Recipient')
  })
})
