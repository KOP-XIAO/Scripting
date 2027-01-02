// services/parse.ts — 行程截图 OCR 文本 -> 结构化行程（火车 / 航班通用）
// 纯函数模块：不引用任何 Scripting 全局对象，可在 Node 里直接跑断言（tools/test-parse.cjs）。
// 隐私：本模块只做字符串处理，不含任何网络请求；识别结果仅交给调用方写入本机 Storage。

import { extractRailTimetable, railStationMarkerState, stripRailStationMarker, type RailStop, type RailStationStates } from "./rail-stops"
export { railJourneyStops, railStationState, type RailStop, type RailStationState } from "./rail-stops"

export type TripMode = "rail" | "flight"

export type ParsedTrip = {
  mode: TripMode
  code: string // 车次 G1234 / 航班号 CA1234
  carrier: string // 复兴号 / 中国国际航空
  fromPlace: string // 出发站 / 出发机场（含航站楼时如 北京首都T3）
  toPlace: string // 到达站 / 到达机场
  departDate: string // yyyy-MM-dd
  departTime: string // HH:mm
  arriveTime: string // HH:mm
  durationMin: number
  gate: string // 检票口（火车）/ 登机口（航班）
  terminal: string // 航站楼（航班），火车留空
  checkIn: string // 值机柜台（航班）
  boardingTime: string // 登机时间（航班）
  baggage: string // 行李转盘（航班）
  seatCar: string // 车厢号（火车）
  seatNo: string // 座位号，如 12A
  seatClass: string // 二等座 / 经济舱
  passenger: string
  railStops?: RailStop[] // 完整识别表；显示时按用户区间裁剪
  railStationStates?: RailStationStates // 显式徽章/标签，绑定识别时的车次与站名
}

const pad2 = (n: number) => String(n).padStart(2, "0")
const stripLeadingZero = (s: string) => s.replace(/^0+(\d)/, "$1")

// 全角 -> 半角（OCR 常见混排），仅处理会干扰解析的符号与数字
export function normalizeOCR(text: string): string {
  return text
    .replace(/[：]/g, ":")
    .replace(/[（]/g, "(")
    .replace(/[）]/g, ")")
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\r/g, "")
}

// 航司名（含常见简称）
const AIRLINES = [
  "中国国际航空", "中国东方航空", "中国南方航空", "海南航空", "厦门航空", "深圳航空",
  "四川航空", "吉祥航空", "春秋航空", "山东航空", "天津航空", "首都航空", "河北航空",
  "国泰航空", "香港航空", "澳门航空", "中华航空", "长荣航空", "全日空", "日本航空",
  "大韩航空", "韩亚航空", "新加坡航空", "酷航", "亚洲航空", "国航", "东航", "南航",
  "海航", "厦航", "深航", "川航", "山航",
]

const FLIGHT_HINTS = /航班|登机口|登机时间|值机|航站楼|机场|承运人|舱|行李转盘/
const ENGLISH_FLIGHT_HINTS = /\b(?:BOARDING\s+PASS|FLIGHT|GATE|DEPARTURE|ARRIVAL)\b|\bFROM\s*[:：]?\s*[A-Z]{3}\b[\s\S]*\bTO\s*[:：]?\s*[A-Z]{3}\b/
const RAIL_HINTS = /车次|检票口|候车|车厢|站台|复兴号|和谐号/

export function detectMode(text: string): TripMode {
  const up = text.toUpperCase()
  const chineseFlightHint = FLIGHT_HINTS.test(text)
  const flightHint = chineseFlightHint || ENGLISH_FLIGHT_HINTS.test(up)
  const railHint = RAIL_HINTS.test(text)
  // 号码形态：火车是单字母前缀（G1234/D2288…），航班是两字符航司码（CA1234 / 3U8888）
  const railCode = /\b[GDCZTKY]\s?\d{3,4}\b/.test(up)
  const flightCode = /\b(?:[A-Z]{2}|[0-9][A-Z])\s?\d{3,4}\b/.test(up)

  if (chineseFlightHint && !railHint) return "flight"
  if (railHint && !chineseFlightHint) return "rail"
  // 无明确线索时先认火车号码（避免「G1234」被 [A-Z]\d 形态误判成航班）
  if (railCode) return "rail"
  if (flightCode) return "flight"
  if (flightHint) return "flight"
  return "rail"
}

function pickTime(text: string): string[] {
  const out: string[] = []
  const re = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const t = `${pad2(Number(m[1]))}:${m[2]}`
    if (!out.includes(t)) out.push(t)
  }
  return out
}

// 日期：2026-10-12 / 10月12日 / 10-12；缺年时用当年，若已过去 90 天以上则视为次年
export function parseDate(text: string, now = new Date()): string {
  let y = 0
  let mo = 0
  let d = 0
  let m = text.match(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/)
  if (m) {
    y = Number(m[1])
    mo = Number(m[2])
    d = Number(m[3])
  } else if ((m = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日?/))) {
    mo = Number(m[1])
    d = Number(m[2])
  } else if ((m = text.match(/\b(\d{1,2})-(\d{1,2})\b/))) {
    mo = Number(m[1])
    d = Number(m[2])
  }
  if (!mo || !d) return ""
  if (!y) {
    y = now.getFullYear()
    const guess = new Date(y, mo - 1, d, 23, 59, 59)
    if (guess.getTime() < now.getTime() - 90 * 86400000) y += 1 // 跨年票据
  }
  return `${y}-${pad2(mo)}-${pad2(d)}`
}

// 历时：历时18分 / 历时 1小时20分 / 飞行时间 2小时15分
export function parseDuration(text: string): number {
  let m = text.match(/(?:历时|飞行时间|航程|时长)\s*(\d{1,3})\s*分(?:钟)?/)
  if (m) return Number(m[1])
  m = text.match(/(?:历时|飞行时间|航程|时长)\s*(?:(\d{1,2})\s*(?:小时|时))?\s*(\d{1,3})\s*分/)
  if (m) return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)
  m = text.match(/(?:历时|飞行时间|航程|时长)\s*(\d{1,2})\s*(?:小时|时)/)
  if (m) return Number(m[1]) * 60
  m = text.match(/\b(\d{1,2})\s*小时\s*(\d{1,3})\s*分/)
  if (m) return Number(m[1]) * 60 + Number(m[2])
  return 0
}

// 只在车站上下文清理开头图标误识别；原始 OCR、航班名称和徽章判定保持独立。
const stationContext = (s: string) => s.trim().replace(/^[\s\[\]【】<>〈〉《》]+/, "")
const cleanPlace = (s: string) => {
  const source = stationContext(s.replace(/[（(].*?[)）]/g, ""))
  const name = stationContext(stripRailStationMarker(source))
    .replace(/[^\u4e00-\u9fa5A-Z0-9]+$/g, "") // 尾部垃圾字符（，、〉等，OCR 常把小图标认成标点）
    .replace(/[站\s]+$/g, "")
    .trim()
  const badgeLabel = /^(?:起\s*[·.、:：]?\s*售|终\s*[·.、:：]?\s*止)/.test(source)
  return badgeLabel || PLACE_STOPWORDS.test(name) || PLACE_BAD_PART.test(name) ? "" : name
}

// 明确乘车区间优先；标记可能粘连、分隔、拆行，也可能两端都标「过」。
const RAIL_PLACE = "((?:[起过终始发到]\\s*[·.、:：]?\\s*)?[\\u4e00-\\u9fa5]{2,12})"
type RailPlaces = { from: string; to: string; stationStates: RailStationStates["stations"] }

function recordStationState(stations: RailStationStates["stations"], raw: string, label?: "始发站" | "终到站") {
  const station = cleanPlace(raw)
  if (!station) return
  const badge = railStationMarkerState(stationContext(raw))
  if (badge) stations.push({ station, state: badge })
  if (label) stations.push({ station, state: label === "始发站" ? "origin" : "terminal" })
}

function parseRailPlaces(text: string): RailPlaces {
  const stationStates: RailStationStates["stations"] = []
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean)
  const explicitFrom = text.match(new RegExp(`(?:乘车站|出发站)\\s*[:：]?\\s*${RAIL_PLACE}`))
  const explicitTo = text.match(new RegExp(`到达站\\s*[:：]?\\s*${RAIL_PLACE}`))
  const arrows = [...text.matchAll(new RegExp(`${RAIL_PLACE}\\s*(?:→|->|—|~|至|-)\\s*${RAIL_PLACE}`, "g"))]
  const from = cleanPlace(explicitFrom?.[1] ?? arrows[0]?.[1] ?? "")
  const to = cleanPlace(explicitTo?.[1] ?? arrows[0]?.[2] ?? "")
  for (const raw of [explicitFrom?.[1], explicitTo?.[1], ...arrows.flatMap((m) => [m[1], m[2]])]) {
    if (raw) recordStationState(stationStates, raw)
  }
  for (const label of text.matchAll(new RegExp(`(?:^|[\\s|,，;；])(始发站|终到站)\\s*[:：]?\\s*${RAIL_PLACE}`, "g"))) {
    if (/(?:非|不\s*是|并\s*非)\s*$/.test(text.slice(0, label.index))) continue
    recordStationState(stationStates, label[2], label[1] as "始发站" | "终到站")
  }
  const fromList: string[] = []
  const toList: string[] = []
  let labeledFrom = "", labeledTo = ""
  const push = (marker: string, raw: string) => {
    const name = cleanPlace(raw)
    if (!name) return
    recordStationState(stationStates, raw)
    const list = marker === "终" || marker === "到" ? toList : fromList
    if (!list.includes(name)) list.push(name)
  }
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]
    const labeled = line.match(new RegExp(`^(出发站|始发站|乘车站|到达站|终到站)\\s*[:：]?\\s*${RAIL_PLACE}`))
    if (labeled) {
      const name = cleanPlace(labeled[2])
      recordStationState(stationStates, labeled[2])
      if (/到达|终到/.test(labeled[1])) labeledTo ||= name
      else labeledFrom ||= name
      // 保留字段内的实际徽章，标签本身不能算作第二个站点。
      line = line.slice(labeled[0].length - labeled[2].length).trim()
    }
    let marked = false
    for (const sameLine of line.matchAll(/(?:^|[ \t]+)([起过终始发到])[ \t]*[·.、:：]?[ \t]*([\u4e00-\u9fa5]{2,12})/g)) {
      const raw = sameLine[0].trim()
      if (stripRailStationMarker(raw) === raw) continue
      push(sameLine[1], raw)
      marked = true
    }
    if (marked) continue
    if (/^[起过终始发到]$/.test(line) && i + 1 < lines.length) {
      const next = stationContext(lines[i + 1]).match(/^([\u4e00-\u9fa5]{2,12})[^\u4e00-\u9fa5]{0,2}$/)
      if (next) {
        push(line, `${line}\n${next[1]}`)
        i += 1
      }
    }
  }
  const origin = from || labeledFrom || fromList[0] || ""
  const badgeTo = fromList.length === 2 && fromList[0] === origin ? fromList[1] : ""
  return { from: origin, to: to || labeledTo || toList[0] || badgeTo, stationStates }
}

// 机场：显式标签优先，其次箭头与相邻的裸城市行，最后才扫描机场/航站楼/三字码。
const FLIGHT_PLACE_BAD = /航空|公司|航班|登机|值机|座位|时间|日期|乘机|旅客|乘客|须知|注意|订单|改签|退票|携带|证件|请|计划|待定|^(?:起飞|出发|到达)机场$/

function cleanFlightPlace(value: string): string {
  const name = stationContext(value.replace(/[（(].*?[)）]/g, ""))
    .replace(/^[\s,，。;；、|]+/, "").replace(/[^\u4e00-\u9fa5A-Za-z0-9]+$/g, "").trim()
  if (!name || FLIGHT_PLACE_BAD.test(name)) return ""
  if (/^[A-Z]{3}$/i.test(name)) return name.toUpperCase()
  return /^[\u4e00-\u9fa5]{2,12}(?:T[1-4])?$/i.test(name) ? name.toUpperCase() : ""
}

function parseFlightPlaces(text: string): { from: string; to: string; terminal: string } {
  const terminalOf = (a: string, b: string) => (a.match(/T[1-4]/) ?? b.match(/T[1-4]/) ?? [""])[0]
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean)
  const labeled = (labels: string) => {
    const re = new RegExp(`^(?:${labels})\\s*[:：]?\\s*(.*)$`, "i")
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(re)
      if (!m) continue
      const inline = cleanFlightPlace(m[1])
      if (inline) return inline
      if (!m[1].trim() && i + 1 < lines.length) return cleanFlightPlace(lines[i + 1])
    }
    return ""
  }
  const fromLabel = labeled("出发城市|出发机场|出发地|起飞机场|出发|FROM")
  const toLabel = labeled("目的地|到达城市|到达机场|到达|TO")
  if (fromLabel || toLabel) {
    return { from: fromLabel, to: toLabel, terminal: terminalOf(fromLabel, toLabel) }
  }

  for (const line of lines) {
    const m = line.trim().match(/^(.{2,24}?)\s*(?:→|->|—|–|~|至|-)\s*(.{2,24})$/)
    if (!m) continue
    const norm = (v: string) => v.replace(/[（(].*?[)）]/g, "").replace(/[，,。;；、]+$/, "").trim()
    const from = norm(m[1]), to = norm(m[2])
    // 严格校验路线可信度，但保留既有可信机场的原始名称与边界符号。
    if (cleanFlightPlace(from) && cleanFlightPlace(to)) {
      return { from, to, terminal: terminalOf(from, to) }
    }
  }

  // 航旅纵横卡片：13:00 北京大兴 / 16:15 深圳宝安T3，时间与城市可拆行。
  const schedule: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([01]?\d|2[0-3])\s*:\s*([0-5]\d)\s*(.*)$/)
    if (!m) continue
    let place = cleanFlightPlace(m[3])
    if (!place && !m[3].trim() && i + 1 < lines.length) {
      const next = lines[i + 1]
      if (!/^(?:[01]?\d|2[0-3])\s*:\s*[0-5]\d/.test(next)) {
        place = cleanFlightPlace(next)
        if (place) i += 1
      }
    }
    if (place) schedule.push(place)
  }
  if (schedule.length === 2 && schedule[0] !== schedule[1]) {
    return { from: schedule[0], to: schedule[1], terminal: terminalOf(schedule[0], schedule[1]) }
  }
  if (schedule.length > 2) return { from: "", to: "", terminal: "" }

  // 仅接受相邻或夹一个时钟的成对城市行；说明文字或单一城市不能补出完整区间。
  for (let i = 0; i + 1 < lines.length; i++) {
    const from = cleanFlightPlace(lines[i])
    const splitByTime = /^(?:[01]?\d|2[0-3])\s*:\s*[0-5]\d$/.test(lines[i + 1])
    const to = cleanFlightPlace(lines[i + (splitByTime ? 2 : 1)] ?? "")
    if (from && to && from !== to) return { from, to, terminal: terminalOf(from, to) }
  }

  const namedAirportish = /([\u4e00-\u9fa5]{2,10}(?:国际)?机场|[\u4e00-\u9fa5]{2,8}(?=T[1-4]))(T[1-4])?/g
  const airportish = /([\u4e00-\u9fa5]{2,10}(?:国际)?机场|\b[A-Z]{3}\b|[\u4e00-\u9fa5]{2,8}(?=T[1-4]))(T[1-4])?/g
  const found: string[] = []
  const upper = text.toUpperCase()
  const collect = (pattern: RegExp, skipTimeZones = false) => {
    let m: RegExpExecArray | null
    while ((m = pattern.exec(upper)) !== null) {
      // 只在 +8 等时区上下文排除三字母元数据，不禁用真实 IATA 机场代码。
      if (skipTimeZones && /^(?:GMT|UTC|CMT)$/.test(m[1])
        && /^\s*[+-]\s*\d{1,2}/.test(upper.slice(m.index + m[0].length))) continue
      const name = cleanFlightPlace(m[1] + (m[2] ?? ""))
      if (name && !found.includes(name)) found.push(name)
    }
  }
  // 成对的中文机场／航站楼证据优先；不足时回退到保留原文顺序的 IATA 扫描。
  collect(namedAirportish)
  if (found.length < 2) {
    found.length = 0
    collect(airportish, true)
  }
  return { from: found[0] ?? "", to: found[1] ?? "", terminal: terminalOf(found[0] ?? "", found[1] ?? "") }
}

// 两个独立时钟列是航班位置兜底的必要证据，避免单个 OCR 块兼任出发和到达。
function flightPlacesFromCandidates(candidates: OCRCandidateBlock[]): { from: string; to: string; terminal: string } {
  const empty = { from: "", to: "", terminal: "" }
  const timed = candidates.filter((c) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(c.content.trim()))
  if (timed.length !== 2) return empty
  const [left, right] = [...timed].sort((a, b) => a.x - b.x)
  if (left.x + left.w > right.x || left.h <= 0 || right.h <= 0 ||
    Math.abs(left.y + left.h / 2 - right.y - right.h / 2) > Math.min(left.h, right.h) / 2) return empty
  const timeY = (left.y + left.h / 2 + right.y + right.h / 2) / 2
  const timeH = Math.max(left.h, right.h)
  const overlaps = (a: OCRCandidateBlock, b: OCRCandidateBlock) => a.x < b.x + b.w && b.x < a.x + a.w
  const places = candidates.filter((c) => {
    if (timed.includes(c) || !cleanFlightPlace(c.content)) return false
    const rowDistance = Math.abs(c.y + c.h / 2 - timeY) / timeH
    return rowDistance > 0.5 && rowDistance < 2.5
  })
  const inColumn = (time: OCRCandidateBlock, other: OCRCandidateBlock) =>
    places.filter((c) => overlaps(c, time) && !overlaps(c, other))
  const fromBlocks = inColumn(left, right), toBlocks = inColumn(right, left)
  if (fromBlocks.length !== 1 || toBlocks.length !== 1 || fromBlocks[0] === toBlocks[0]) return empty
  const from = cleanFlightPlace(fromBlocks[0].content), to = cleanFlightPlace(toBlocks[0].content)
  if (!from || !to || from === to) return empty
  const terminal = (from.match(/T[1-4]/) ?? to.match(/T[1-4]/) ?? [""])[0]
  return { from, to, terminal }
}

// 车站块停用词：长得像站名但不是站名
const PLACE_STOPWORDS = /^(起|过|终|始|发|到|改签|退票|灵活行|乘车码|复兴号|和谐号|智能动车组|绿巨人)$/
const PLACE_BAD_PART = /[0-9:：]|乘车|检票|座位|历时|出发|到达|时间|日期|车次|票价|信息|订单|起\s*售|终\s*止|售票|规则|说明|提示|须知|状态/

// 用时间字高衡量车站行间距，避免长截图的归一化高度缩小后丢掉车站块。
function placesFromCandidates(candidates: OCRCandidateBlock[]): RailPlaces {
  const stationStates: RailStationStates["stations"] = []
  const empty = { from: "", to: "", stationStates }
  const timed = candidates.filter((c) => /^\d{2}:\d{2}$/.test(c.content.trim()))
  if (!timed.length) return empty
  const timeY = timed[0].y + timed[0].h / 2

  const stationish = candidates.filter((c) => {
    const t = stationContext(c.content)
    if (!/^(?:[起过终始发到]\s*[·.、:：]?\s*)?[\u4e00-\u9fa5]{2,10}[^\u4e00-\u9fa5]{0,2}$/.test(t)) return false
    if (!cleanPlace(t)) return false
    const rowDistance = Math.abs(c.y + c.h / 2 - timeY) / timed[0].h
    return rowDistance > 0.5 && rowDistance < 2.5
  })
  if (!stationish.length) return empty
  stationish.sort((a, b) => a.x + a.w / 2 - (b.x + b.w / 2))
  for (const block of stationish) {
    recordStationState(stationStates, block.content)
    for (const badge of candidates) {
      const gap = block.x - (badge.x + badge.w)
      const dy = Math.abs(block.y + block.h / 2 - badge.y - badge.h / 2)
      if (/^[起过终始]$/.test(badge.content.trim()) && gap >= -0.01 && gap < 0.06 && dy < 0.025) {
        recordStationState(stationStates, `${badge.content.trim()} ${block.content}`)
      }
    }
  }
  const first = stationish[0], last = stationish[stationish.length - 1]
  const stationAt = (block: OCRCandidateBlock) => {
    const name = cleanPlace(block.content)
    const ambiguous = stationish.some((other) => cleanPlace(other.content) !== name &&
      block.x < other.x + other.w && other.x < block.x + block.w &&
      block.y < other.y + other.h && other.y < block.y + block.h)
    return ambiguous ? "" : name
  }
  const from = stationAt(first), to = stationAt(last)
  if (from === to) {
    const columns = timed.filter((block) => Math.abs(block.y + block.h / 2 - timeY) < 0.025).sort((a, b) => a.x - b.x)
    if (!from || stationish.some((block) => cleanPlace(block.content) !== from) || columns.length !== 2 ||
      columns[0].x + columns[0].w > columns[1].x) return empty
    const overlaps = (station: OCRCandidateBlock, time: OCRCandidateBlock) => station.x < time.x + time.w && time.x < station.x + station.w
    const inColumn = (i: number) => stationish.every((block) => overlaps(block, columns[i]) && !overlaps(block, columns[1 - i]))
    // A single station needs independent column evidence; duplicates cannot establish a second endpoint.
    return { from: inColumn(0) ? from : "", to: inColumn(1) ? to : "", stationStates }
  }
  return { from, to: first.x + first.w <= last.x ? to : "", stationStates }
}

function parseRail(text: string, flat: string, now: Date, candidates: OCRCandidateBlock[] = []): ParsedTrip {
  const main = parseRailPlaces(text)
  if (main.from && main.from === main.to) main.to = ""
  const positional = placesFromCandidates(candidates)
  const places = {
    from: main.from || (positional.from !== main.to ? positional.from : ""),
    to: main.to || (positional.to !== main.from ? positional.to : ""),
  }
  const stationStates = [...main.stationStates, ...positional.stationStates]
  const times = pickTime(flat)
  const code = (flat.match(/\b([GDCZTKY]\s?\d{1,4})\b/) ?? ["", ""])[1].replace(/\s+/g, "")
  const carrier = (flat.match(/(复兴号|和谐号|智能动车组|绿巨人)/) ?? ["", ""])[1]

  // 「检票口:11B」「检票口Q：11B检票口」（信息图标被认成字母）「11B检票口」三种形态
  let gateM = flat.match(
    /检票口\s*[:：]?\s*(?:[A-Za-z]{1,2}\s*[:：]\s*)?([0-9]{1,2}\s*[A-Za-z]{1,2}|[A-Za-z]{1,2}\s*[0-9]{1,2}|[0-9]{1,3})/,
  )
  if (!gateM) gateM = flat.match(/([0-9]{1,2}\s*[A-Za-z]{1,2})\s*检票口/)
  const gate = gateM ? gateM[1].replace(/\s+/g, "").toUpperCase() : ""

  let seatCar = ""
  let seatNo = ""
  const seatM = flat.match(/(\d{1,2})\s*车(?:厢)?\s*([0-9]{1,3}\s*[A-Fa-f]?)/)
  if (seatM) {
    seatCar = stripLeadingZero(seatM[1])
    seatNo = seatM[2].replace(/\s+/g, "").toUpperCase()
  } else {
    const carOnly = flat.match(/(\d{1,2})\s*车(?:厢)?/)
    if (carOnly) seatCar = stripLeadingZero(carOnly[1])
  }
  const seatClass = (flat.match(/(商务座|特等座|一等座|二等座|无座|硬座|软座|硬卧|软卧|动卧)/) ?? ["", ""])[1]

  const passenger = (flat.match(/乘车人\s*[:\s]*([\u4e00-\u9fa5]{1,6}|[A-Za-z]{2,20})/) ?? ["", ""])[1]

  return {
    mode: "rail",
    code,
    ...(stationStates.length ? { railStationStates: { code, stations: stationStates } } : {}),
    carrier,
    fromPlace: places.from,
    toPlace: places.to,
    departDate: parseDate(flat, now),
    departTime: times[0] ?? "",
    arriveTime: times[1] ?? "",
    durationMin: parseDuration(flat),
    gate,
    terminal: "",
    checkIn: "",
    boardingTime: "",
    baggage: "",
    seatCar,
    seatNo,
    seatClass,
    passenger,
  }
}

function parseFlight(text: string, flat: string, now: Date, candidates: OCRCandidateBlock[] = []): ParsedTrip {
  const up = flat.toUpperCase() // 号码/闸口等拉丁字段大小写无关
  const main = parseFlightPlaces(text)
  let places = main
  if (!main.from || !main.to) {
    const positional = flightPlacesFromCandidates(candidates)
    if (!main.from && !main.to) places = positional
    else if (main.from === positional.from && !main.to) {
      places = { from: main.from, to: positional.to, terminal: main.terminal || positional.terminal }
    } else if (!main.from && main.to === positional.to) {
      places = { from: positional.from, to: main.to, terminal: main.terminal || positional.terminal }
    }
  }

  // 先摘出登机时间，避免被当成起飞/到达时间
  const labeledTime = (label: RegExp) => {
    const m = up.match(new RegExp(`(?:${label.source})\\s*[:：]?\\s*([01]?\\d|2[0-3])\\s*:\\s*([0-5]\\d)`))
    return m?.index == null ? null : { value: `${pad2(Number(m[1]))}:${m[2]}`, index: m.index, length: m[0].length }
  }
  const boarding = labeledTime(/登机时间|\bBOARDING\s+TIME\b/)
  const departure = labeledTime(/\bDEPARTURE(?:\s+TIME)?\b/)
  const arrival = labeledTime(/\bARRIVAL(?:\s+TIME)?\b/)
  let timesSource = flat
  if (boarding) timesSource = flat.slice(0, boarding.index) + " " + flat.slice(boarding.index + boarding.length)
  const times = pickTime(timesSource)

  const code = (up.match(/\b((?:[A-Z]{2}|\d[A-Z]|[A-Z]\d)\s?\d{3,4})\b/) ?? ["", ""])[1].replace(/\s+/g, "")
  const carrier =
    AIRLINES.find((a) => flat.includes(a)) ??
    (flat.match(/([\u4e00-\u9fa5]{2,8}航空(?:公司)?)/) ?? ["", ""])[1]

  const gateM = up.match(/(?:登机口|\bGATE\b)\s*[:：]?\s*([A-Z]?\s*\d{1,3}[A-Z]?)/)
  const gate = gateM ? gateM[1].replace(/\s+/g, "") : ""

  const checkM = up.match(/值机柜台\s*[:\s]*([A-Z]?\d{1,3}\s*[-~—]\s*[A-Z]?\d{1,3}|[A-Z]?\d{1,3}|[A-Z])(?=\s|$)/)
  const checkIn = checkM ? checkM[1].replace(/\s+/g, "") : ""

  const seatM = up.match(/(?:座位\s*(?:号)?|\bSEAT(?:\s+NO\.?)?\b)\s*[:：]?\s*(\d{1,3}\s*[A-Z])/)
  let seatNo = seatM ? seatM[1].replace(/\s+/g, "") : ""
  if (!seatNo) {
    const bareSeat = [...up.matchAll(/\b(\d{1,3}\s*[A-Z])\b/g)]
      .find((match) => match[1].replace(/\s+/g, "") !== gate)
    if (bareSeat) seatNo = bareSeat[1].replace(/\s+/g, "")
  }
  const seatClass = (flat.match(/(超级经济舱|经济舱|公务舱|商务舱|头等舱)/) ?? ["", ""])[1]

  const baggage = (flat.match(/行李(?:转盘|提取处|转盘号)\s*[:\s]*(\d{1,2})/) ?? ["", ""])[1]
  const passenger = (flat.match(/(?:乘机人|旅客|乘客)\s*[:\s]*([\u4e00-\u9fa5]{1,6}|[A-Za-z]{2,20})/) ?? ["", ""])[1]
  const terminal = places.terminal || (flat.match(/\b(T[1-4])\b/) ?? ["", ""])[1]
  const departTime = departure?.value ?? times[0] ?? ""
  const arriveTime = arrival?.value ?? times[1] ?? ""
  const durationMin = parseDuration(flat) || tripDurationMinutes({ durationMin: 0, departTime, arriveTime })

  return {
    mode: "flight",
    code,
    carrier,
    fromPlace: places.from,
    toPlace: places.to,
    departDate: parseDate(flat, now),
    departTime,
    arriveTime,
    durationMin,
    gate,
    terminal,
    checkIn,
    boardingTime: boarding?.value ?? "",
    baggage,
    seatCar: "",
    seatNo,
    seatClass,
    passenger,
  }
}

// Vision 识别块（含位置），OCR 层把 boundingBox 打平后传入
export type OCRCandidateBlock = {
  content: string
  x: number
  y: number
  w: number
  h: number
}

export function parseTripText(
  rawText: string,
  now = new Date(),
  modeHint: TripMode | "auto" = "auto",
  candidates: OCRCandidateBlock[] = [],
): ParsedTrip {
  const normalized = normalizeOCR(rawText)
  const table = extractRailTimetable(normalized)
  const text = table.text
  const flat = text.replace(/\n/g, " ")
  const mode = modeHint === "auto" ? detectMode(normalized) : modeHint
  const trip = mode === "flight" ? parseFlight(text, flat, now, candidates) : parseRail(text, flat, now, table.hasTable ? [] : candidates)
  if (mode === "rail") {
    if (table.stops.length) trip.railStops = table.stops
    const stations = [...(trip.railStationStates?.stations ?? []), ...table.stationStates]
      .filter((fact, i, facts) => facts.findIndex((other) => other.station === fact.station && other.state === fact.state) === i)
    if (stations.length) trip.railStationStates = { code: trip.code, stations }
  }
  return trip
}

// -------------------------------------------------------------
// 展示辅助（纯函数，widget 与 App 共用）
// -------------------------------------------------------------
type TimeLike = {
  departDate: string
  departTime: string
  durationMin: number
  arriveTime?: string
}

export function departTimestamp(trip: { departDate: string; departTime: string }): number {
  if (!trip.departDate || !trip.departTime) return 0
  const t = new Date(`${trip.departDate}T${trip.departTime}:00`).getTime()
  return Number.isFinite(t) ? t : 0
}

// 实际历时优先；否则按钟点差推算，早于出发视为跨午夜。
// 跨时区航班需要填写实际历时，避免本地钟点差误导。
export function tripDurationMinutes(trip: { durationMin: number; departTime: string; arriveTime?: string }): number {
  if (Number.isFinite(trip.durationMin) && trip.durationMin > 0) return Math.round(trip.durationMin)
  const clock = (value: string) => {
    const m = value.match(/^([01]?\d|2[0-3]):([0-5]\d)$/)
    return m ? Number(m[1]) * 60 + Number(m[2]) : null
  }
  const start = clock(trip.departTime)
  const end = clock(trip.arriveTime ?? "")
  return start == null || end == null ? 0 : (end - start + 1440) % 1440
}

export function durationText(trip: { durationMin: number; departTime: string; arriveTime?: string }): string {
  const total = tripDurationMinutes(trip)
  if (!total) return "时长待补"
  const h = Math.floor(total / 60), m = total % 60
  if (!h) return `${m} 分`
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`
}

export function arriveTimestamp(trip: TimeLike): number {
  const dep = departTimestamp(trip)
  return dep ? dep + tripDurationMinutes(trip) * 60000 : 0
}

// 双单位倒计时：>=24h 显示天｜小时；<24h 显示小时｜分钟。
export function countdownText(trip: TimeLike, now = Date.now()): string {
  const dep = departTimestamp(trip)
  if (!dep) return "待补全时间"
  const arr = arriveTimestamp(trip)
  if (tripDurationMinutes(trip) > 0 && arr && now >= arr) return "行程已结束"
  if (now >= dep) return tripDurationMinutes(trip) > 0 ? "行程中" : "已出发 · 到达时间待补"
  const minutes = Math.floor((dep - now) / 60000)
  if (minutes < 1) return "即将出发"
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} 天｜${Math.floor((minutes % 1440) / 60)} 小时`
  return `${Math.floor(minutes / 60)} 小时｜${minutes % 60} 分`
}

export function isDepartureToday(dateStr: string, now = Date.now()): boolean {
  const date = new Date(now)
  if (!Number.isFinite(date.getTime())) return false
  const localDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
  return dateStr === localDate
}

export function weekdayText(dateStr: string): string {
  if (!dateStr) return ""
  const d = new Date(`${dateStr}T00:00:00`)
  if (Number.isNaN(d.getTime())) return ""
  return "周" + "日一二三四五六"[d.getDay()]
}

export function monthDayText(dateStr: string): string {
  if (!dateStr) return ""
  const m = dateStr.match(/^\d{4}-(\d{2})-(\d{2})$/)
  if (!m) return dateStr
  return `${Number(m[1])}月${Number(m[2])}日`
}

export function gateLabel(mode: TripMode): string {
  return mode === "flight" ? "登机口" : "检票口"
}

export function carrierLabel(mode: TripMode): string {
  return mode === "flight" ? "航空公司" : "车型"
}

export function placeLabel(mode: TripMode): string {
  return mode === "flight" ? "机场" : "车站"
}

export function seatText(trip: { mode: TripMode; seatCar: string; seatNo: string; seatClass: string }): string {
  if (trip.mode === "flight") {
    return [trip.seatNo, trip.seatClass].filter(Boolean).join(" ") || "—"
  }
  const seat = [trip.seatCar ? `${trip.seatCar}车` : "", trip.seatNo].filter(Boolean).join("")
  return [seat, trip.seatClass].filter(Boolean).join(" ") || "—"
}

export function routeText(trip: { fromPlace: string; toPlace: string }): string {
  return `${trip.fromPlace || "—"} → ${trip.toPlace || "—"}`
}

export function modeLabel(mode: TripMode): string {
  return mode === "flight" ? "航班" : "火车"
}

export function modeSymbol(mode: TripMode): string {
  return mode === "flight" ? "airplane.departure" : "tram.fill"
}

// 识别后自检：返回缺失的关键字段名，供 App 提示手动补全
export function missingFields(trip: ParsedTrip): string[] {
  const out: string[] = []
  const placeLabel = trip.mode === "flight" ? "机场" : "车站"
  if (!trip.code) out.push(trip.mode === "flight" ? "航班号" : "车次")
  if (!trip.fromPlace) out.push(`出发${placeLabel}`)
  if (!trip.toPlace) out.push(`到达${placeLabel}`)
  if (!trip.departTime) out.push("出发时间")
  if (!trip.gate) out.push(gateLabel(trip.mode))
  if (!trip.seatNo) out.push("座位号")
  return out
}
