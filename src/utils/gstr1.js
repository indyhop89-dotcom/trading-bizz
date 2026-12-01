// GSTR-1 builder — turns one entity's outward invoices and credit/debit notes
// for a period into the tables of the GST offline tool:
//   b2b, b2cl, b2cs, cdnr, hsn(b2b), hsn(b2c), docs
// Column headers match the offline tool's Excel template, so each sheet can be
// pasted straight in. Pure functions — no Supabase here (tested in __tests__).
//
// Rules used:
//   * B2B   — buyer has a GSTIN. One row per invoice per GST rate.
//   * B2CL  — no GSTIN, inter-state, invoice value above B2CL_LIMIT (₹1,00,000
//             since Aug 2024). One row per invoice per rate.
//   * B2CS  — every other unregistered sale, summed by place of supply + rate.
//   * CDNR  — credit/debit notes to a buyer with a GSTIN. Notes to unregistered
//             buyers are listed in `skipped` (CDNUR needs export type / B2CL
//             reference, which the app doesn't hold) for manual entry.
//   * HSN   — by HSN/SAC + rate, split B2B / B2C. SAC (starts 99) → UQC NA.
//   * Docs  — invoice number range per series, with cancelled count.
import { GST_STATES } from '../constants/states'

export const B2CL_LIMIT = 100000

const r2 = n => Math.round((Number(n) || 0) * 100) / 100
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function gstDate(iso) {
  if (!iso) return ''
  const [y, m, d] = String(iso).slice(0, 10).split('-')
  return `${d}-${MON[Number(m) - 1]}-${y.slice(2)}`
}

export function stateCodeOf(party) {
  if (!party) return ''
  const c = String(party.state_code || '').trim()
  if (/^\d{1,2}$/.test(c)) return c.padStart(2, '0')
  const g = String(party.gstin || '').trim()
  return /^\d{2}/.test(g) ? g.slice(0, 2) : ''
}
export function placeOfSupply(code) {
  if (!code) return ''
  const s = GST_STATES.find(x => x.code === code)
  return s ? `${code}-${s.name}` : code
}

const UQC = { nos: 'NOS', no: 'NOS', pcs: 'PCS', pc: 'PCS', piece: 'PCS', pieces: 'PCS', kg: 'KGS', kgs: 'KGS', mtr: 'MTR', mtrs: 'MTR', meter: 'MTR', metre: 'MTR',
  box: 'BOX', boxes: 'BOX', set: 'SET', sets: 'SET', pair: 'PRS', pairs: 'PRS', prs: 'PRS', ltr: 'LTR', litre: 'LTR', liter: 'LTR', dozen: 'DOZ', doz: 'DOZ',
  bag: 'BAG', bags: 'BAG', roll: 'ROL', rolls: 'ROL', ton: 'TON', tonne: 'TON', mt: 'MTS', gms: 'GMS', gm: 'GMS', g: 'GMS', bundle: 'BDL', bdl: 'BDL', ctn: 'CTN', carton: 'CTN', unit: 'UNT', units: 'UNT' }
export function uqcOf(unit, code) {
  if (String(code || '').startsWith('99')) return 'NA'
  return UQC[String(unit || '').trim().toLowerCase()] || 'OTH'
}

const hasGstin = p => /^[0-9A-Z]{15}$/.test(String(p?.gstin || '').trim().toUpperCase())

// Groups an invoice's lines by GST rate (the offline tool wants one row per rate).
function byRate(lines) {
  const m = new Map()
  for (const l of lines) {
    const rate = Number(l.gst_rate) || 0
    m.set(rate, r2((m.get(rate) || 0) + (Number(l.taxable_amount) || 0)))
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0])
}

/**
 * @param seller    { gstin, state_code }
 * @param invoices  [{ invoice_no, invoice_date, total_amount, is_interstate, status, buyer: {name,gstin,state_code}, lines: [...] }]
 *                  — every invoice in the period INCLUDING cancelled ones (used for Docs only)
 * @param notes     [{ note_no, note_date, note_type, total_amount, status, receiver: {...}, lines: [...] }]
 */
export function buildGstr1({ seller, invoices = [], notes = [] }) {
  const b2b = [], b2cl = [], b2csMap = new Map(), cdnr = [], skipped = []
  const hsn = { b2b: new Map(), b2c: new Map() }
  const sellerState = stateCodeOf(seller)

  const live = invoices.filter(i => i.status !== 'cancelled' && i.status !== 'draft')
  for (const inv of live) {
    const buyer = inv.buyer || {}
    const posCode = stateCodeOf(buyer) || sellerState
    const pos = placeOfSupply(posCode)
    const value = r2(inv.total_amount)
    const registered = hasGstin(buyer)
    const interstate = inv.is_interstate ?? (posCode && sellerState && posCode !== sellerState)
    const lines = inv.lines || []

    if (registered) {
      for (const [rate, taxable] of byRate(lines)) {
        b2b.push({ 'GSTIN/UIN of Recipient': String(buyer.gstin).toUpperCase(), 'Receiver Name': buyer.name || '',
          'Invoice Number': inv.invoice_no || '', 'Invoice date': gstDate(inv.invoice_date), 'Invoice Value': value,
          'Place Of Supply': pos, 'Reverse Charge': 'N', 'Applicable % of Tax Rate': '', 'Invoice Type': 'Regular B2B',
          'E-Commerce GSTIN': '', 'Rate': rate, 'Taxable Value': taxable, 'Cess Amount': 0 })
      }
    } else if (interstate && value > B2CL_LIMIT) {
      for (const [rate, taxable] of byRate(lines)) {
        b2cl.push({ 'Invoice Number': inv.invoice_no || '', 'Invoice date': gstDate(inv.invoice_date), 'Invoice Value': value,
          'Place Of Supply': pos, 'Applicable % of Tax Rate': '', 'Rate': rate, 'Taxable Value': taxable, 'Cess Amount': 0, 'E-Commerce GSTIN': '' })
      }
    } else {
      for (const [rate, taxable] of byRate(lines)) {
        const k = `${pos}|${rate}`
        const cur = b2csMap.get(k) || { 'Type': 'OE', 'Place Of Supply': pos, 'Applicable % of Tax Rate': '', 'Rate': rate, 'Taxable Value': 0, 'Cess Amount': 0, 'E-Commerce GSTIN': '' }
        cur['Taxable Value'] = r2(cur['Taxable Value'] + taxable)
        b2csMap.set(k, cur)
      }
    }

    const bucket = registered ? hsn.b2b : hsn.b2c
    for (const l of lines) {
      const code = String(l.hsn_code || '').trim()
      const rate = Number(l.gst_rate) || 0
      const k = `${code}|${rate}`
      const cur = bucket.get(k) || { 'HSN': code, 'Description': l.description || l.product_name || '', 'UQC': uqcOf(l.unit, code),
        'Total Quantity': 0, 'Total Value': 0, 'Rate': rate, 'Taxable Value': 0, 'Integrated Tax Amount': 0,
        'Central Tax Amount': 0, 'State/UT Tax Amount': 0, 'Cess Amount': 0 }
      if (cur['UQC'] !== 'NA') cur['Total Quantity'] = r2(cur['Total Quantity'] + (Number(l.qty) || 0))
      const tax = (Number(l.igst_amount) || 0) + (Number(l.cgst_amount) || 0) + (Number(l.sgst_amount) || 0)
      cur['Total Value'] = r2(cur['Total Value'] + (Number(l.total_amount) || (Number(l.taxable_amount) || 0) + tax))
      cur['Taxable Value'] = r2(cur['Taxable Value'] + (Number(l.taxable_amount) || 0))
      cur['Integrated Tax Amount'] = r2(cur['Integrated Tax Amount'] + (Number(l.igst_amount) || 0))
      cur['Central Tax Amount'] = r2(cur['Central Tax Amount'] + (Number(l.cgst_amount) || 0))
      cur['State/UT Tax Amount'] = r2(cur['State/UT Tax Amount'] + (Number(l.sgst_amount) || 0))
      bucket.set(k, cur)
    }
  }

  for (const n of notes.filter(x => x.status !== 'cancelled' && x.status !== 'draft')) {
    const rcv = n.receiver || {}
    if (!hasGstin(rcv)) { skipped.push({ type: 'Credit/Debit note to unregistered buyer (enter in CDNUR by hand)', no: n.note_no, date: n.note_date, value: r2(n.total_amount) }); continue }
    const pos = placeOfSupply(stateCodeOf(rcv) || sellerState)
    const lines = (n.lines && n.lines.length) ? n.lines : [{ gst_rate: n.gst_rate, taxable_amount: n.taxable_amount }]
    for (const [rate, taxable] of byRate(lines)) {
      cdnr.push({ 'GSTIN/UIN of Recipient': String(rcv.gstin).toUpperCase(), 'Receiver Name': rcv.name || '',
        'Note Number': n.note_no || '', 'Note Date': gstDate(n.note_date), 'Note Type': n.note_type === 'debit_note' ? 'D' : 'C',
        'Place Of Supply': pos, 'Reverse Charge': 'N', 'Note Supply Type': 'Regular B2B', 'Note Value': r2(n.total_amount),
        'Applicable % of Tax Rate': '', 'Rate': rate, 'Taxable Value': taxable, 'Cess Amount': 0 })
    }
  }

  // Docs — series = invoice number with its trailing digits removed.
  const series = new Map()
  for (const inv of invoices.filter(i => i.status !== 'draft' && i.invoice_no)) {
    const m = String(inv.invoice_no).match(/^(.*?)(\d+)(\D*)$/)
    const key = m ? `${m[1]}…${m[3]}` : inv.invoice_no
    const num = m ? Number(m[2]) : 0
    const cur = series.get(key) || { from: inv.invoice_no, to: inv.invoice_no, min: num, max: num, total: 0, cancelled: 0 }
    if (num < cur.min) { cur.min = num; cur.from = inv.invoice_no }
    if (num > cur.max) { cur.max = num; cur.to = inv.invoice_no }
    cur.total++
    if (inv.status === 'cancelled') cur.cancelled++
    series.set(key, cur)
  }
  const docs = [...series.values()].map(s => ({ 'Nature of Document': 'Invoices for outward supply', 'Sr. No. From': s.from, 'Sr. No. To': s.to, 'Total Number': s.total, 'Cancelled': s.cancelled }))
  const noteSeries = notes.filter(n => n.status !== 'draft' && n.note_no)
  for (const [type, label] of [['credit_note', 'Credit Note'], ['debit_note', 'Debit Note']]) {
    const list = noteSeries.filter(n => n.note_type === type).map(n => n.note_no).sort()
    if (list.length) docs.push({ 'Nature of Document': label, 'Sr. No. From': list[0], 'Sr. No. To': list[list.length - 1], 'Total Number': list.length, 'Cancelled': noteSeries.filter(n => n.note_type === type && n.status === 'cancelled').length })
  }

  const sortHsn = m => [...m.values()].sort((a, b) => a.HSN.localeCompare(b.HSN) || a.Rate - b.Rate)
  return { b2b, b2cl, b2cs: [...b2csMap.values()], cdnr, hsnB2b: sortHsn(hsn.b2b), hsnB2c: sortHsn(hsn.b2c), docs, skipped }
}

export const GSTR1_SHEETS = [
  ['b2b', 'b2b'], ['b2cl', 'b2cl'], ['b2cs', 'b2cs'], ['cdnr', 'cdnr'], ['hsn(b2b)', 'hsnB2b'], ['hsn(b2c)', 'hsnB2c'], ['docs', 'docs'],
]

const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Excel-2003 XML workbook, one sheet per GSTR-1 table (same no-library
// approach as the ledger and invoice Excel exports).
export function gstr1WorkbookXML(data, headersFor) {
  const sheets = GSTR1_SHEETS.map(([name, key]) => {
    const rows = data[key] || []
    const headers = rows.length ? Object.keys(rows[0]) : (headersFor?.[key] || [])
    const head = `<Row>${headers.map(h => `<Cell ss:StyleID="b"><Data ss:Type="String">${esc(h)}</Data></Cell>`).join('')}</Row>`
    const body = rows.map(r => `<Row>${headers.map(h => {
      const v = r[h]
      return typeof v === 'number' ? `<Cell><Data ss:Type="Number">${v}</Data></Cell>` : `<Cell><Data ss:Type="String">${esc(v)}</Data></Cell>`
    }).join('')}</Row>`).join('\n')
    return `<Worksheet ss:Name="${esc(name)}"><Table>\n${head}\n${body}\n</Table></Worksheet>`
  })
  return `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="b"><Font ss:Bold="1"/></Style></Styles>
${sheets.join('\n')}
</Workbook>`
}

// Headers for empty sheets, so the workbook always has every table laid out.
export const GSTR1_HEADERS = {
  b2b: ['GSTIN/UIN of Recipient', 'Receiver Name', 'Invoice Number', 'Invoice date', 'Invoice Value', 'Place Of Supply', 'Reverse Charge', 'Applicable % of Tax Rate', 'Invoice Type', 'E-Commerce GSTIN', 'Rate', 'Taxable Value', 'Cess Amount'],
  b2cl: ['Invoice Number', 'Invoice date', 'Invoice Value', 'Place Of Supply', 'Applicable % of Tax Rate', 'Rate', 'Taxable Value', 'Cess Amount', 'E-Commerce GSTIN'],
  b2cs: ['Type', 'Place Of Supply', 'Applicable % of Tax Rate', 'Rate', 'Taxable Value', 'Cess Amount', 'E-Commerce GSTIN'],
  cdnr: ['GSTIN/UIN of Recipient', 'Receiver Name', 'Note Number', 'Note Date', 'Note Type', 'Place Of Supply', 'Reverse Charge', 'Note Supply Type', 'Note Value', 'Applicable % of Tax Rate', 'Rate', 'Taxable Value', 'Cess Amount'],
  hsnB2b: ['HSN', 'Description', 'UQC', 'Total Quantity', 'Total Value', 'Rate', 'Taxable Value', 'Integrated Tax Amount', 'Central Tax Amount', 'State/UT Tax Amount', 'Cess Amount'],
  hsnB2c: ['HSN', 'Description', 'UQC', 'Total Quantity', 'Total Value', 'Rate', 'Taxable Value', 'Integrated Tax Amount', 'Central Tax Amount', 'State/UT Tax Amount', 'Cess Amount'],
  docs: ['Nature of Document', 'Sr. No. From', 'Sr. No. To', 'Total Number', 'Cancelled'],
}
