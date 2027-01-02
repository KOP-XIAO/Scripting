// Focused offline regressions for OCR flight parsing. All fixtures are synthetic.
// NODE_PATH=<node_modules containing esbuild> node trip-reminder/tools/test-flight-parser.cjs [--evidence]
const assert = require("node:assert/strict")
const path = require("node:path")
const vm = require("node:vm")
const esbuild = require("esbuild")
const root = path.dirname(__dirname)
const { outputFiles } = esbuild.buildSync({
  entryPoints: [path.join(root, "services", "parse.ts")], bundle: true,
  format: "cjs", platform: "node", write: false,
})
const loaded = { exports: {} }
vm.runInNewContext(outputFiles[0].text, { module: loaded, exports: loaded.exports }, { filename: "parse.ts" })
const P = loaded.exports
const now = new Date("2026-10-01T09:00:00")
const parse = (text, candidates = []) => P.parseTripText(text, now, "auto", candidates)
let count = 0
function test(name, run) { run(); console.log(`✓ ${++count}. ${name}`) }
function evidence(name, trip) {
  if (!process.argv.includes("--evidence")) return
  const { mode, code, fromPlace, toPlace, departTime, arriveTime, boardingTime, gate, seatNo } = trip
  console.log(`EVIDENCE ${name} ${JSON.stringify({ mode, code, fromPlace, toPlace, departTime, arriveTime, boardingTime, gate, seatNo })}`)
}
const block = (content, x, y, w = 0.18, h = 0.06) => ({ content, x, y, w, h })
const clocks = [block("08:00", 0.08, 0.68), block("10:20", 0.74, 0.68)]
const cities = [block("北京", 0.08, 0.56), block("上海", 0.74, 0.56)]

test("separate bare Chinese city lines survive OCR punctuation and whitespace", () => {
  const trip = parse(["中国国际航空", "CA1234", " 北京，", " 上海。", "２０２６-１０-１２", "08:00", "10:20", "登机口：C12", "座位：32A"].join("\n"))
  assert.equal(trip.mode, "flight")
  assert.equal(trip.fromPlace, "北京")
  assert.equal(trip.toPlace, "上海")
  assert.equal(trip.gate, "C12")
  evidence("bare-cities", trip)
  const clockSeparated = parse("CA1234\n北京\n08:00\n上海\n10:20")
  assert.equal(clockSeparated.fromPlace, "北京")
  assert.equal(clockSeparated.toPlace, "上海")
})

test("Chinese endpoint labels accept cities, airports, full-width colons and spaces", () => {
  for (const [fromLabel, toLabel, from, to] of [
    ["出发", "到达", "北京", "上海"],
    ["出发城市", "到达城市", "北京", "上海"],
    ["出发地", "目的地", "北京", "上海"],
    ["起飞机场", "到达机场", "北京首都国际机场", "上海虹桥国际机场"],
    ["出发机场", "到达机场", "成都天府T2", "北京大兴"],
  ]) {
    const trip = parse(`CA1234\n${fromLabel}： ${from}，\n${toLabel} : ${to}。\n08:00\n10:20`)
    assert.equal(trip.fromPlace, from, fromLabel)
    assert.equal(trip.toPlace, to, toLabel)
    if (fromLabel === "起飞机场") evidence("airport-labels", trip)
  }
})

test("split labels work and explicit labels beat arrows and IATA scanning", () => {
  const split = parse("CA1234\n出发城市：\n北京\n到达城市：\n上海\n08:00\n10:20")
  assert.equal(split.fromPlace, "北京")
  assert.equal(split.toPlace, "上海")
  const priority = parse("CA1234\n出发城市：北京\n到达城市：上海\n成都 → 广州\nSIN\nLHR\n08:00\n10:20")
  assert.equal(priority.fromPlace, "北京")
  assert.equal(priority.toPlace, "上海")
  const lateLabels = parse("CA1234\n08:00\n出发城市：北京\n10:20\n到达城市：上海")
  assert.equal(lateLabels.fromPlace, "北京")
  assert.equal(lateLabels.toPlace, "上海")
  const ornaments = parse("CA1234\n】北京首都〉\n【上海虹桥】\n08:00\n10:20")
  assert.equal(ornaments.fromPlace, "北京首都")
  assert.equal(ornaments.toPlace, "上海虹桥")
})

test("existing arrow routes and terminals remain supported", () => {
  for (const separator of ["→", "->", "—", "–", "~", "至", "-"]) {
    const trip = parse(`CA1234\n北京首都T3 ${separator} 上海虹桥T2\n08:00\n10:20`)
    assert.equal(trip.fromPlace, "北京首都T3", separator)
    assert.equal(trip.toPlace, "上海虹桥T2", separator)
    assert.equal(trip.terminal, "T3", separator)
  }
})

test("missing arrivals and arbitrary CJK prose are never invented as airports", () => {
  const missing = parse("CA1234\n出发城市：北京\n08:00\n10:20")
  assert.equal(missing.fromPlace, "北京")
  assert.equal(missing.toPlace, "")
  evidence("missing-arrival", missing)
  for (const text of [
    "CA1234\n注意事项\n08:00\n10:20",
    "CA1234\n旅客须知\n请勿迟到\n08:00\n10:20",
    "CA1234\n起飞机场：\n登机口\n08:00\n10:20",
  ]) {
    const trip = parse(text)
    assert.equal(trip.fromPlace, "", text)
    assert.equal(trip.toPlace, "", text)
  }
})

test("English boarding pass parses labeled IATA, flight, gate, seat and times", () => {
  const trip = parse([
    "BOARDING PASS", "BOARDING TIME： 07:20", "FLIGHT : CA1234",
    "FROM : SFO", "TO : JFK", "DEPARTURE : 08:00", "ARRIVAL : 10:20",
    "GATE : C12", "SEAT : 32A", "SIN", "LHR",
  ].join("\n"))
  assert.equal(trip.mode, "flight")
  assert.equal(trip.code, "CA1234")
  assert.equal(trip.fromPlace, "SFO")
  assert.equal(trip.toPlace, "JFK")
  assert.equal(trip.departTime, "08:00")
  assert.equal(trip.arriveTime, "10:20")
  assert.equal(trip.boardingTime, "07:20")
  assert.equal(trip.gate, "C12")
  assert.equal(trip.seatNo, "32A")
  evidence("english-boarding-pass", trip)
})

test("English flight markers detect flight-only text without stealing rail codes", () => {
  const flight = parse("BOARDING PASS\nFROM: SFO\nTO: JFK\nDEPARTURE: 08:00\nARRIVAL: 10:20\nGATE: C12\nSEAT: 32A")
  assert.equal(flight.mode, "flight")
  assert.equal(flight.fromPlace, "SFO")
  assert.equal(flight.toPlace, "JFK")
  assert.equal(P.detectMode("FROM: SFO\nTO: JFK"), "flight")
  assert.equal(P.detectMode("G1234\nGATE: 6A\nSEAT: 12A"), "rail")
})

test("two clock columns bound positional city recovery", () => {
  const before = JSON.stringify([...clocks, ...cities])
  const trip = parse("CA1234\n2026-10-12\n08:00\n10:20\n登机口 B08\n座位 12A", [...clocks, ...cities])
  assert.equal(trip.fromPlace, "北京")
  assert.equal(trip.toPlace, "上海")
  assert.equal(JSON.stringify([...clocks, ...cities]), before)
  evidence("positional-candidates", trip)
})

test("positional recovery rejects missing, extra, misaligned and shared evidence", () => {
  const text = "CA1234\n08:00\n10:20"
  for (const candidates of [
    [clocks[0], ...cities],
    [...clocks, cities[0]],
    [...clocks, ...cities, block("11:30", 0.40, 0.68)],
    [block("99:99", 0.08, 0.68), block("10:20", 0.74, 0.68), ...cities],
    [clocks[0], block("10:20", 0.74, 0.30), ...cities],
    [...clocks, block("北京", 0.08, 0.56, 0.84)],
    [...clocks, block("北京", 0.08, 0.56), block("北京", 0.74, 0.56)],
    [...clocks, block("登机口", 0.08, 0.56), block("座位号", 0.74, 0.56)],
  ]) {
    const trip = parse(text, candidates)
    assert.equal(trip.fromPlace, "")
    assert.equal(trip.toPlace, "")
  }
})

test("candidates never override complete text or conflicting partial routes", () => {
  const complete = parse("CA1234\n成都 → 广州\n08:00\n10:20", [...clocks, ...cities])
  assert.equal(complete.fromPlace, "成都")
  assert.equal(complete.toPlace, "广州")
  const conflicting = parse("CA1234\n出发城市：成都\n08:00\n10:20", [...clocks, ...cities])
  assert.equal(conflicting.fromPlace, "成都")
  assert.equal(conflicting.toPlace, "")
  const matching = parse("CA1234\n出发城市：北京\n08:00\n10:20", [...clocks, ...cities])
  assert.equal(matching.fromPlace, "北京")
  assert.equal(matching.toPlace, "上海")
})

test("Hanglv Zongheng detail keeps scheduled route, seat and duration ahead of actual arrival", () => {
  const text = [
    "南方航空CZ3152", "北京大兴-深圳宝安T3", "计划2026-12-27 13:00-16:15",
    "实际到达时间 15:53", "54K", "舱位 经济舱（V）", "⑦ 航班已到达 2026-12-27 15:53",
  ].join("\n")
  const trip = parse(text)
  assert.equal(trip.mode, "flight")
  assert.equal(trip.code, "CZ3152")
  assert.equal(trip.carrier, "南方航空")
  assert.equal(trip.fromPlace, "北京大兴")
  assert.equal(trip.toPlace, "深圳宝安T3")
  assert.equal(trip.departDate, "2026-12-27")
  assert.equal(trip.departTime, "13:00")
  assert.equal(trip.arriveTime, "16:15")
  assert.equal(trip.durationMin, 195)
  assert.equal(trip.seatNo, "54K")
  assert.equal(trip.seatClass, "经济舱")
  assert.equal(trip.terminal, "T3")
  evidence("hanglv-detail", trip)
})

test("Hanglv Zongheng card combines time and city in order without borrowing another endpoint", () => {
  for (const text of [
    "12-27\n2026\n南方航空 CZ3152\n13:00\n北京大兴\n16:15 深圳宝安T3",
    "CZ3152\n13:00 北京大兴\n16:15 深圳宝安T3",
    "CZ3152\n13:00\n北京大兴\n16:15\n深圳宝安T3",
  ]) {
    const trip = parse(text)
    assert.equal(trip.fromPlace, "北京大兴", text)
    assert.equal(trip.toPlace, "深圳宝安T3", text)
    assert.equal(trip.departTime, "13:00", text)
    assert.equal(trip.arriveTime, "16:15", text)
    assert.equal(trip.durationMin, 195, text)
  }
  for (const text of [
    "CZ3152\n13:00 北京大兴",
    "CZ3152\n13:00 北京大兴\n16:15 深圳宝安T3\n17:00 广州",
  ]) {
    const trip = parse(text)
    assert.equal(trip.fromPlace, "", text)
    assert.equal(trip.toPlace, "", text)
  }
  const reverse = parse("CZ3152\n13:00 深圳宝安T3\n16:15 北京大兴")
  assert.equal(reverse.fromPlace, "深圳宝安T3")
  assert.equal(reverse.toPlace, "北京大兴")
})

test("flight header dates are not routes and scheduled airports plus letter counters survive", () => {
  const text = [
    "行程1《东航MU5338 01-04周一", "11:30", "计划", "深圳宝安T3", "已值机",
    "计划13:40", "上海虹桥T2", "计划", "近期执29次，准点25次，取消1次",
    "值机柜台 F", "登机口 待定", "舱位图 47J",
  ].join("\n")
  const trip = parse(text)
  assert.equal(trip.mode, "flight")
  assert.equal(trip.code, "MU5338")
  assert.equal(trip.fromPlace, "深圳宝安T3")
  assert.equal(trip.toPlace, "上海虹桥T2")
  assert.equal(trip.departDate, "2027-01-04")
  assert.equal(trip.departTime, "11:30")
  assert.equal(trip.arriveTime, "13:40")
  assert.equal(trip.durationMin, 130)
  assert.equal(trip.checkIn, "F")
  assert.equal(trip.gate, "")
  assert.equal(trip.terminal, "T3")
  assert.equal(trip.seatNo, "47J")
  const noAirports = parse("行程1《东航MU5338 01-04周一\n11:30\n计划\n已值机")
  assert.equal(noAirports.fromPlace, "")
  assert.equal(noAirports.toPlace, "")
  evidence("header-date-and-scheduled-airports", trip)
})

test("named airports outrank timezone metadata without disabling genuine IATA fallback", () => {
  for (const zone of ["GMT", "UTC", "CMT"]) {
    const text = [
      "行程2《东航MU8629 01-05周二", `16:50 ${zone}+8计划`, "上海虹桥T1",
      `计划${zone}+8`, "剩余3天出发", "19:20", "香港国际T1", "值机柜台 B", "登机口 待定",
    ].join("\n")
    const trip = parse(text)
    assert.equal(trip.fromPlace, "上海虹桥T1", zone)
    assert.equal(trip.toPlace, "香港国际T1", zone)
    assert.equal(trip.departTime, "16:50", zone)
    assert.equal(trip.arriveTime, "19:20", zone)
    assert.equal(trip.checkIn, "B", zone)
    assert.equal(trip.gate, "", zone)
  }
  const timezoneOnly = parse("MU8629\n16:50 GMT+8计划\n计划GMT+8\n19:20")
  assert.equal(timezoneOnly.fromPlace, "")
  assert.equal(timezoneOnly.toPlace, "")
  const iata = parse("CA1234\n08:00\nSFO\n计划\n10:20\nJFK")
  assert.equal(iata.fromPlace, "SFO")
  assert.equal(iata.toPlace, "JFK")
})

test("standalone seat code does not steal an already recognized boarding gate", () => {
  const trip = parse("CA1234\n北京 → 上海\n08:00\n10:20\nGATE C12\n54K")
  assert.equal(trip.gate, "C12")
  assert.equal(trip.seatNo, "54K")
  const gateOnly = parse("CA1234\n北京 → 上海\n08:00\n10:20\nGATE C12")
  assert.equal(gateOnly.gate, "C12")
  assert.equal(gateOnly.seatNo, "")
})

console.log(`Flight parser assertions passed: ${count} groups`)
