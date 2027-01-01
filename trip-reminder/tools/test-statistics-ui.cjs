#!/usr/bin/env node
'use strict';
// Actual page components with isolated hook state and synthetic, memory-only native APIs.
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');
const ROOT = path.resolve(__dirname, '..');
let bundled;
const trip = (id, fields = {}) => ({
  id, mode: 'rail', code: 'G1001', fromPlace: '测试甲', toPlace: '测试乙',
  departDate: '2099-01-03', departTime: '', arriveTime: '', durationMin: 60,
  createdAt: '2099-01-01T00:00:00Z', archivedAt: '2099-01-04T00:00:00Z', ...fields,
});
const records = () => [
  trip('rail-2099'), trip('flight-2099', { mode: 'flight', fromPlace: '测试机场甲', toPlace: '测试机场乙', durationMin: 120 }),
  trip('rail-2098', { departDate: '2098-02-04', durationMin: 30 }),
  trip('active', { archivedAt: undefined, durationMin: 9999 }),
];
function fixture(trips = records(), themeKey = 'ticket', accentKey) {
  const storage = new Map([['rail.trips', JSON.parse(JSON.stringify(trips))], ['rail.theme', themeKey]]);
  if (accentKey) storage.set('rail.accent', accentKey);
  const bags = new Map(), answers = [], sheets = [];
  let activeBag, cursor = 0, root;
  const native = new Proxy({
    Navigation: { present: async ({ element }) => { root = element; }, useDismiss: () => () => {} },
    Script: { exit() {} }, useEffect() {}, useObservable: () => ({ value: 'home' }),
    useState(initial) {
      const bag = activeBag, index = cursor++;
      if (!(index in bag)) bag[index] = typeof initial === 'function' ? initial() : initial;
      return [bag[index], value => { bag[index] = typeof value === 'function' ? value(bag[index]) : value; }];
    },
  }, { get: (target, key) => key in target ? target[key] : key });
  const sandbox = {
    module: { exports: {} }, console,
    __jsx: (type, props, ...children) => ({ type, props: { ...props, children } }), __Fragment: 'Fragment',
    require(name) { assert.equal(name, 'scripting'); return native; },
    Storage: { get: key => storage.get(key), set: (key, value) => { storage.set(key, value); return true; }, remove: key => storage.delete(key) },
    Widget: { reloadAll() {} },
    Dialog: {
      alert: async options => { throw new Error(`Unexpected alert: ${JSON.stringify(options)}`); },
      actionSheet: async options => {
        sheets.push(options);
        assert.ok(answers.length, 'every action sheet must have a queued answer');
        return answers.shift()(options);
      },
    },
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(bundled, sandbox, { filename: 'statistics-ui-memory.cjs' });
  function invoke(element) {
    if (element.type.name === 'TripStatisticsPage' && element.props.today === undefined) {
      element = { ...element, props: { ...element.props, today: '2099-01-31' } };
    }
    const previous = activeBag, previousCursor = cursor;
    if (!bags.has(element.type)) bags.set(element.type, []);
    activeBag = bags.get(element.type); cursor = 0;
    try { return element.type(element.props); }
    finally { activeBag = previous; cursor = previousCursor; }
  }
  function expand(value, width = 240) {
    if (Array.isArray(value)) return value.map(item => expand(item, width));
    if (!value || typeof value !== 'object' || !value.type) return value;
    if (typeof value.type === 'function') return expand(invoke(value), width);
    if (value.type === 'GeometryReader') {
      const render = value.props.render || value.props.children.flat(Infinity).find(child => typeof child === 'function');
      assert.equal(typeof render, 'function', 'GeometryReader must expose the actual render callback');
      return { ...value, props: { ...value.props, children: [expand(render({ size: { width, height: 120 } }), width)] } };
    }
    return { ...value, props: { ...value.props, children: expand(value.props.children, width) } };
  }
  function nodes(value) {
    if (Array.isArray(value)) return value.flatMap(nodes);
    if (!value || typeof value !== 'object' || !value.type) return [];
    return [value, ...nodes(value.props.children), ...nodes(value.props.footer)];
  }
  const texts = tree => nodes(tree).filter(node => node.type === 'Text').map(node => node.props.children.flat(Infinity).join(''));
  function mount(element, recursive = false) {
    assert.equal(typeof element?.type, 'function', 'navigation must target an actual component');
    let tree;
    const page = { render(width = 240) { tree = recursive ? expand(element, width) : invoke(element); return tree; },
      nodes: () => nodes(tree), texts: () => texts(tree), get tree() { return tree; } };
    page.render(); return page;
  }
  const home = mount(root);
  const link = (page, label) => {
    const links = page.nodes().filter(node => node.type === 'NavigationLink' && texts(node).includes(label));
    assert.equal(links.length, 1, `expected actual navigation link ${label}`);
    return links[0].props.destination;
  };
  const archiveLabel = home.texts().find(text => /^查看归档记录（\d+）$/.test(text));
  const archiveElement = link(home, archiveLabel), archive = mount(archiveElement);
  const detailElement = link(archive, '查看详细统计'), detail = mount(detailElement, true);
  return { storage, home, archive, detail, archiveElement, detailElement, sheets, nodes, texts,
    exports: sandbox.module.exports, mount,
    async choose(buttonText, optionText) {
      const buttons = detail.nodes().filter(node => node.type === 'Button' &&
        [node.props.title, ...texts(node)].some(label => typeof label === 'string' && label.includes(buttonText)));
      assert.equal(buttons.length, 1, `expected selector button ${buttonText}`);
      answers.push(options => {
        const items = options.actions || options.options;
        assert.ok(Array.isArray(items), 'action sheet must provide options');
        const index = items.findIndex(item => (typeof item === 'string' ? item : (item.label || item.title)) === optionText);
        assert.ok(index >= 0, `missing action sheet option ${optionText}`);
        return index;
      });
      await buttons[0].props.action();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(answers.length, 0, 'selector must consume the queued action sheet');
      detail.render();
    },
  };
}
function visible(page, ...labels) {
  for (const label of labels) assert.ok(page.texts().includes(label), `missing actual visible text: ${label}`);
  assert.equal(page.texts().some(text => /NaN|Infinity/.test(text)), false);
}
const tests = [];
const test = (name, run) => tests.push([name, run]);

function statistic(f, label, value) {
  assert.ok(f.detail.nodes().some(node => ['VStack', 'HStack'].includes(node.type) &&
    f.texts(node).includes(label) && f.texts(node).includes(value)), `expected ${label}: ${value}`);
}
function statsBlock(f, heading) {
  const block = f.detail.nodes().find(node => node.type === 'VStack' &&
    node.props.children.flat(Infinity).some(child => child?.type === 'HStack' && f.texts(child)[0] === heading));
  assert.ok(block, `expected actual statistics block ${heading}`);
  return block;
}
function rankedNames(f) {
  const section = statsBlock(f, '常用车站与机场');
  return section.props.children.flat(Infinity).filter(node => node?.type === 'HStack' && node.props.key).map(node => f.texts(node));
}
function assertModeSymbol(f, block, symbol, label) {
  assert.ok(f.nodes(block).some(node => node.type === 'HStack' && f.texts(node).some(text => text.includes(label)) &&
    f.nodes(node).some(child => child.type === 'Image' && child.props.systemName === symbol)),
  `expected ${symbol} beside ${label}`);
}
function expandMore(f) {
  const toggle = f.detail.nodes().find(node => node.type === 'Toggle' && node.props.title === '时长、完整度与统计说明');
  assert.ok(toggle, 'secondary analysis must have a native expansion control');
  if (!toggle.props.value) { toggle.props.onChanged(true); f.detail.render(); }
}
function expandPeriods(f) {
  const toggle = f.detail.nodes().find(node => node.type === 'Toggle' && node.props.title.startsWith('展开全部 '));
  if (toggle && !toggle.props.value) { toggle.props.onChanged(true); f.detail.render(); }
}
test('actual archive navigation propagates light/dark themes and detail reads latest saved edits and deletes', () => {
  for (const themeKey of ['ticket', 'midnight']) {
    const f = fixture(records(), themeKey), theme = f.exports.THEMES[themeKey];
    assert.equal(f.archiveElement.props.theme.ink, theme.ink, 'home must pass the chosen theme to archive');
    assert.equal(f.detailElement.props.theme.ink, theme.ink, 'archive must pass the theme to detail');
    assert.equal(f.detail.tree.props.foregroundStyle, undefined, 'native navigation must retain adaptive system foreground');
    assert.ok(f.detail.nodes().some(node => node.props.background === theme.cardTop));
    statistic(f, '累计行程', '2 次'); statistic(f, '累计时长', '3 小时');
    assert.equal(f.archive.nodes().some(node => node.type === 'Section' && node.props.title === '常用车站与机场'), false);
    const saved = f.storage.get('rail.trips');
    f.storage.set('rail.trips', saved.map(record => record.id === 'rail-2099' ? { ...record, fromPlace: '测试新城', durationMin: 90 } : record));
    f.home.render(); f.detail.render();
    statistic(f, '累计时长', '3 小时 30 分钟');
    assert.ok(rankedNames(f).some(row => row.includes('测试新城')), 'mounted detail must read the new endpoint');
    f.storage.set('rail.trips', f.storage.get('rail.trips').filter(record => !record.archivedAt));
    f.archive.render(); f.detail.render();
    statistic(f, '累计行程', '0 次'); statistic(f, '累计时长', '暂无时长');
    assert.equal(rankedNames(f).length, 0);
  }
});
test('year and mode action sheets change actual totals, duration, trend and rankings independently', async () => {
  const f = fixture();
  expandMore(f);
  await f.choose('趋势范围：', '12 个月');
  await f.choose('年份：', '2099 年');
  statistic(f, '累计行程', '2 次'); statistic(f, '累计时长', '3 小时');
  visible(f.detail, '图示 2 次行程');
  f.home.render(); f.archive.render();
  await f.choose('出行方式：', '航班');
  statistic(f, '累计行程', '1 次'); statistic(f, '累计时长', '2 小时');
  visible(f.detail, '图示 1 次行程', '已知时长 1 次 · 缺少时长 0 次');
  assert.equal(rankedNames(f).length, 2);
  assert.ok(rankedNames(f).every(row => row.some(text => text.startsWith('航班 ·'))));
  await f.choose('出行方式：', '火车');
  statistic(f, '累计行程', '1 次'); statistic(f, '累计时长', '1 小时');
  await f.choose('年份：', '2098 年');
  statistic(f, '累计时长', '30 分钟'); visible(f.detail, '图示 1 次行程');
  await f.choose('出行方式：', '航班');
  statistic(f, '累计行程', '0 次'); statistic(f, '平均每次', '暂无可用时长');
  assert.equal(rankedNames(f).length, 0);
  await f.choose('年份：', '全部年份');
  statistic(f, '累计行程', '1 次'); statistic(f, '累计时长', '2 小时');
});
test('place metric actions render departure and arrival rankings from the selected records', async () => {
  const f = fixture([trip('a'), trip('b', { fromPlace: '测试丙', toPlace: '测试乙' })]);
  assert.ok(rankedNames(f)[0].includes('测试乙'), 'combined ranking must put the twice-arrived endpoint first');
  await f.choose('站点排行：', '出发');
  assert.equal(rankedNames(f).length, 2);
  assert.equal(rankedNames(f).some(row => row.includes('测试乙')), false, 'zero-departure endpoint must disappear');
  await f.choose('站点排行：', '到达');
  assert.equal(rankedNames(f).length, 1);
  assert.ok(rankedNames(f)[0].includes('测试乙') && rankedNames(f)[0].includes('2 次'));
  statistic(f, '累计行程', '2 次');
  await f.choose('站点排行：', '合计');
  assert.equal(rankedNames(f).length, 3);
});
// These assertions inspect native structure and callbacks, not iOS measurement or pixels.
test('statistics share one continuous themed scroll surface with internal headings and dividers', () => {
  const headings = [ '出行概览', '周度趋势', '出行方式', '常用车站与机场', '常用路线', '更多分析', '时长统计', '数据完整度', '统计说明'];
  for (const themeKey of Object.keys(fixture().exports.THEMES)) {
    for (const trips of [records(), []]) {
      const f = fixture(trips, themeKey), theme = f.exports.THEMES[themeKey];
      expandMore(f);
      assert.equal(f.detail.tree.type, 'ZStack');
      assert.equal(f.detail.tree.props.navigationTitle, '出行统计');
      assert.equal(f.detail.tree.props.navigationBarTitleDisplayMode, 'inline');
      assert.equal(f.detail.tree.props.background, theme.cardTop, 'root background must cover content and empty edges');
      assert.equal(f.detail.tree.props.frame.maxHeight, 'infinity', 'page root fills the finite viewport');
       const [backdrop, scroll] = f.detail.tree.props.children.flat(Infinity);
       assert.equal(backdrop.type, 'Rectangle');
       assert.equal(backdrop.props.fill, theme.cardTop);
       assert.equal(backdrop.props.frame.maxHeight, 'infinity');
       assert.equal(backdrop.props.ignoresSafeArea.regions, 'container');
       assert.equal(backdrop.props.ignoresSafeArea.edges, 'all');
       assert.equal(scroll.type, 'ScrollView');
       assert.equal(scroll.props.background, theme.cardTop);
       assert.equal(scroll.props.frame, undefined, 'scroll view must not claim infinite vertical space');
      assert.equal(f.detail.nodes().filter(node => node.type === 'ScrollView').length, 1);
      assert.equal(f.detail.nodes().some(node => ['List', 'Section'].includes(node.type)), false);
      const content = scroll.props.children.flat(Infinity)[0];
       assert.equal(content.props.background, theme.cardTop, 'long content paints its own background beyond the viewport');
      assert.equal(content.type, 'VStack');
      assert.equal(content.props.frame.maxWidth, 'infinity');
      assert.equal(content.props.spacing, 16);
      assert.deepEqual(JSON.parse(JSON.stringify(content.props.padding)), { horizontal: 16, top: 12, bottom: 24 });
      for (const heading of headings) {
        const block = statsBlock(f, heading);
        const headingRow = block.props.children.flat(Infinity)[0];
        assert.equal(headingRow.type, 'HStack');
        assert.equal(headingRow.props.spacing, 7);
        const icon = f.nodes(headingRow).find(node => node.type === 'Image');
        assert.equal(icon.props.font, 13);
        assert.equal(icon.props.foregroundStyle, theme.sub);
        assert.equal(icon.props.accessibilityHidden, true);
        const title = f.nodes(headingRow).find(node => node.type === 'Text');
        assert.equal(title.props.font, 'subheadline');
        assert.equal(title.props.fontWeight, 'semibold');
        assert.equal(title.props.foregroundStyle, theme.ink);
        assert.equal(block.props.frame.maxWidth, 'infinity');
      }
      const dividers = f.detail.nodes().filter(node => node.type === 'Rectangle' && node.props.frame.height === 1 && node.props.fill === theme.accentSoft);
      assert.equal(dividers.length, 2);
      for (const divider of dividers) {
        assert.equal(divider.props.fill, theme.accentSoft);
        assert.equal(divider.props.frame.height, 1);
      }
      for (const node of f.detail.nodes()) {
        assert.equal(node.props.clipShape, undefined, 'no segmented card corners');
        assert.equal(node.props.listRowBackground, undefined);
        assert.equal(node.props.listRowInsets, undefined);
        if (typeof node.props.background === 'string') assert.equal(node.props.background, theme.cardTop);
        if (node !== f.detail.tree && node !== backdrop) assert.notEqual(node.props.frame?.maxHeight, 'infinity', 'scroll content must have bounded vertical geometry');
        if (node.type === 'Text') assert.ok([theme.ink, theme.sub, theme.accent].includes(node.props.foregroundStyle),
          `unthemed statistics text: ${f.texts(node).join('')}`);
      }
      const filters = f.detail.nodes().filter(node => node.type === 'Button');
      assert.equal(filters.length, 7);
       const paired = content.props.children.flat(Infinity)[0];
       assert.equal(paired.type, 'HStack');
       assert.equal(f.nodes(paired).filter(node => node.type === 'Button').length, 2);
      for (const button of filters) {
        const label = f.nodes(button).find(node => node.type === 'Text');
        assert.equal(label.props.foregroundStyle, theme.ink);
         assert.equal(button.props.buttonStyle, 'plain');
         assert.ok(button.props.frame.minHeight >= 32);
          if (!f.texts(button).some(label => label.startsWith('站点排行：'))) {
            assert.equal(button.props.frame.minHeight, 36);
            assert.equal(button.props.frame.maxWidth, 'infinity');
            assert.equal(button.props.background.type, 'RoundedRectangle');
            assert.equal(button.props.background.props.fill, theme.accentSoft);
          }
      }
    }
  }
});
test('weekly and monthly charts reserve native stack height, equal flexible columns and bottom-anchored bars', async () => {
  const f = fixture(records(), 'midnight');
  for (const range of [90, 30, 12]) {
    if (range !== 90) await f.choose('趋势范围：', range === 30 ? '最近 30 日' : '12 个月');
    const expectedBarWidth = range === 90 ? 10 : range === 30 ? 16 : 12;
    for (const width of [201, 260, 320]) {
      f.detail.render(width);
      const section = trendBlock(f);
      const row = section.props.children.flat(Infinity).find(node => node?.type === 'VStack');
      assert.ok(row.props.frame.minHeight >= 210, 'the populated native scroll block must reserve the entire chart and captions');
      assert.equal(f.nodes(section).some(node => node.type === 'GeometryReader'), false,
        'monthly chart sizing must not depend on GeometryReader in scroll flow');
      const children = row.props.children.flat(Infinity).filter(node => node?.type);
      const chart = children.find(node => node.type === 'HStack' && node.props.frame?.height === 170);
      assert.ok(chart, 'chart must report a fixed 170-point height to the row');
      const columns = chart.props.children.flat(Infinity).filter(node => node?.type);
      assert.equal(columns.length, range === 12 ? 12 : range === 30 ? 5 : 13);
      assert.ok(columns.length * expectedBarWidth + (columns.length - 1) * chart.props.spacing <= width, 'fixed bars and column gaps fit narrow content widths');
      for (const [columnIndex, column] of columns.entries()) {
        assert.equal(column.type, 'VStack');
        assert.equal(column.props.frame.minWidth, 0);
        assert.equal(column.props.frame.maxWidth, 'infinity');
        assert.equal(column.props.frame.width, undefined, 'native HStack must distribute equal flexible columns');
        assert.equal(column.props.frame.minHeight, 170);
        assert.equal(column.props.frame.maxHeight, 170);
        const [count, barArea, month] = column.props.children.flat(Infinity);
        assert.equal(count.props.frame.height, 20);
        assert.equal(barArea.type, 'VStack');
        assert.equal(barArea.props.frame.height, 122);
        assert.equal(month.props.frame.height, 20);
        assert.equal(20 + 122 + 20 + 2 * column.props.spacing, 170);
        assert.equal(barArea.props.frame.alignment, 'bottom');
        const bars = barArea.props.children.flat(Infinity);
        assert.equal(bars.length, 1, 'the maximum-height bar must not compete with a Spacer minimum length');
        const [bar] = bars;
        assert.equal(bar.type, 'VStack');
         assert.equal(bar.props.spacing, 0);
         const segments = f.nodes(bar).filter(node => node.type === 'Rectangle');
         assert.ok(Math.abs(segments.reduce((sum, node) => sum + node.props.frame.height, 0) - bar.props.frame.height) < 1e-8);
        assert.equal(bar.props.frame.width, expectedBarWidth);
        const total = Number(f.texts(count)[0]);
        assert.equal(bar.props.frame.height, total / 2 * 122, 'bar heights retain the actual counts and maximum');
        assert.equal(count.props.font, range === 90 ? 10 : 11);
        assert.equal(month.props.font, range === 90 ? 9 : range === 30 ? 10 : 11);
        assert.equal(month.props.frame.width, range === 90 ? 30 : undefined);
        assert.equal(f.texts(month)[0], range === 12 ? column.props.key.slice(5) : range === 30 || columnIndex % 2 === 0 ? column.props.key.slice(5).replace('-', '/') : '');
      }
      const peakIndex = children.findIndex(node => node.type === 'Text' && f.texts(node)[0].startsWith('最多出行：'));
      assert.ok(peakIndex > children.indexOf(chart), 'peak caption must occupy a sibling slot after the whole chart');
      assert.equal(children[peakIndex].props.lineLimit, 2);
      for (const node of f.detail.nodes().filter(node => node.type === 'VStack' && node.props.accessibilityHidden && node.props.frame.height === 6)) {
        assert.equal(node.props.frame.height, 6, 'frequency readers need a fixed-height outer native stack');
        assert.equal(node.props.children.flat(Infinity)[0].type, 'GeometryReader');
      }
    }
  }
  const empty = fixture([]);
  const section = trendBlock(empty);
  const row = section.props.children.flat(Infinity).find(node => node?.type === 'VStack');
  assert.equal(row.props.frame.minHeight, 0, 'empty chart copy must not reserve a tall blank chart');
});
test('empty, unknown and year-zero records keep truthful labels and finite bounded zero geometry', async () => {
  for (const trips of [[], [trip('unknown', { departDate: 'unknown', durationMin: 0, fromPlace: '', toPlace: '' })]]) {
    const f = fixture(trips);
    expandMore(f);
    await f.choose('趋势范围：', '12 个月');
    statistic(f, '累计行程', `${trips.length} 次`);
    statistic(f, '平均每次', '暂无可用时长'); statistic(f, '最长行程', '暂无可用时长');
    visible(f.detail, '图示 0 次行程', '已知时长 0 次 · 缺少时长 ' + trips.length + ' 次');
    assert.ok(f.detail.texts().some(text => text.includes('当前范围暂无地点记录')));
    if (trips.length) assert.ok(f.detail.texts().some(text => text.includes('1 次缺少有效日期，未计入趋势和出行天数')));
    for (const width of [0, 80, 240]) {
      f.detail.render(width);
      const fills = f.detail.nodes().filter(node => node.type === 'RoundedRectangle' && node.props.fill === f.detailElement.props.theme.accent);
      assert.ok(fills.length >= 2);
      assert.ok(fills.every(node => Number.isFinite(node.props.frame.width) && node.props.frame.width >= 0 && node.props.frame.width <= width));
      assert.equal(fills.filter(node => node.props.frame.width === 0).length, width === 0 || trips.length === 0 ? 2 : 1,
        'each zero mode count must draw a zero-width fill; an unknown date still counts as a trip');
    }
  }
  const f = fixture([trip('year-zero', { departDate: '0000-02-29', durationMin: 0 })]);
  expandMore(f);
  await f.choose('年份：', '0 年');
  await f.choose('趋势范围：', '12 个月');
  statistic(f, '累计行程', '1 次'); visible(f.detail, '图示 1 次行程', '已知时长 0 次 · 缺少时长 1 次');
  for (const width of [201, 260, 320]) {
    f.detail.render(width);
    const columns = f.detail.nodes().filter(node => node.type === 'VStack' && /^0000-\d\d$/.test(node.props.key || ''));
    assert.equal(columns.length, 12);
    for (const column of columns) {
      const bar = column.props.children.flat(Infinity)[1].props.children.flat(Infinity)[0];
      const zero = column.props.key !== '0000-02';
      assert.ok(Number.isFinite(bar.props.frame.width) && bar.props.frame.width >= 0 && bar.props.frame.width <= width);
      assert.ok(Number.isFinite(bar.props.frame.height) && bar.props.frame.height >= 0 && bar.props.frame.height <= 122);
      assert.equal(bar.props.frame.height === 0, zero, 'zero months must have zero height, not decorative positive bars');
      assert.ok(column.props.accessibilityLabel.includes(zero ? '：0 次' : '：1 次'));
    }
  }
});

test('recent 90 days default, scope switching and year clipping update overview and rankings', async () => {
  const f = fixture();
  expandMore(f);
  const columns = () => f.detail.nodes().filter(node => node.type === 'VStack' && /^\d{4}-\d\d(?:-\d\d)?$/.test(node.props.key || ''));
  visible(f.detail, '趋势范围：最近 90 日', '图示 2 次行程');
  assert.equal(columns().length, 13);
  assert.equal(columns()[0].props.key, '2098-11-03');
  assert.equal(columns().at(-1).props.key, '2099-01-26');
  statistic(f, '累计行程', '2 次');
  const beforeRanking = rankedNames(f);
  await f.choose('趋势范围：', '12 个月');
  assert.equal(f.sheets.at(-1).title, '趋势范围');
  visible(f.detail, '趋势范围：12 个月');
  assert.equal(columns().length, 12);
  statistic(f, '累计行程', '3 次');
  assert.notDeepEqual(rankedNames(f), beforeRanking, '12-month scope restores the older archived trip');
  await f.choose('趋势范围：', '最近 90 日');
  await f.choose('年份：', '2099 年');
  assert.equal(columns().length, 5);
  assert.equal(columns()[0].props.key, '2099-01-01');
  assert.equal(columns().at(-1).props.key, '2099-01-26');
  assert.ok(f.detail.texts().some(text => text.includes('滚动窗口再与所选年份取交集')));
  await f.choose('年份：', '2098 年');
  await f.choose('出行方式：', '航班');
  assert.equal(columns().length, 0);
  visible(f.detail, '图示 0 次行程');
  assert.ok(f.detail.texts().some(text => text.startsWith('2098-11-03 — 2098-12-31。')));
});

function trendBlock(f) { return statsBlock(f, f.detail.texts().includes('周度趋势') ? '周度趋势' : '月度趋势'); }
function chartColumns(f) {
  return f.nodes(trendBlock(f)).filter(node => node.type === 'VStack' && /^\d{4}-\d\d(?:-\d\d)?$/.test(node.props.key || ''));
}
function legendRows(f) {
  return f.nodes(trendBlock(f)).filter(node => node.type === 'HStack' && node.props.key && node.props.accessibilityElement === 'combine' && f.nodes(node).some(child => child.type === 'RoundedRectangle'));
}
test('dimension selector changes actual period segments and legends without changing totals or rankings', async () => {
  const trips = [trip('a', { departDate: '2099-01-03', code: 'G1' }), trip('b', { departDate: '2099-01-10', code: 'G2', toPlace: '测试丙' }),
    trip('c', { departDate: '2099-01-11', fromPlace: '', toPlace: '', code: '' })];
  const f = fixture(trips), ranking = rankedNames(f);
  for (const [dimension, label] of [['departure', '出发站'], ['arrival', '到达站'], ['code', '车次或航班号']]) {
    if (dimension !== 'departure') await f.choose('分区：', label);
    visible(f.detail, `分区：${label}`, '图示 3 次行程');
    statistic(f, '累计行程', '3 次');
    assert.deepEqual(rankedNames(f), ranking);
    const expected = f.exports.archiveTrendTimeline(trips, { trendDays: 90, today: '2099-01-31' }, dimension);
    const rows = legendRows(f);
    assert.equal(rows.length, expected.series.length);
    assert.equal(rows.reduce((sum, row) => sum + Number(f.texts(row).at(-1).split(' ')[0]), 0), 3);
    for (const item of expected.series) {
      const row = rows.find(row => row.props.key === item.key);
      assert.deepEqual(f.texts(row), [item.label, `${item.total} 次`]);
    }
    for (const column of chartColumns(f)) {
      const month = expected.periods.find(period => period.key === column.props.key);
      const bars = f.nodes(column).filter(node => node.type === 'Rectangle');
      assert.equal(bars.length, month.segments.filter(segment => segment.count > 0).length);
      for (const bar of bars) {
        const segment = month.segments.find(segment => segment.key === bar.props.key);
        assert.equal(bar.props.frame.height, segment.count / Math.max(...expected.periods.map(period => period.total)) * 122);
        const dot = f.nodes(rows.find(row => row.props.key === segment.key)).find(node => node.type === 'RoundedRectangle');
        assert.equal(bar.props.fill, dot.props.fill);
        assert.ok(column.props.accessibilityLabel.includes(`${expected.series.find(item => item.key === segment.key).label} ${segment.count} 次`));
      }
    }
  }
  assert.equal(f.sheets.at(-1).title, '选择柱图分区');
});
test('all themes use six readable series colors and preserve complete top-four other unknown coverage', () => {
  const trips = Array.from({ length: 7 }, (_, index) => trip(`category-${index}`, { fromPlace: index === 6 ? '' : `测试地点${index}`, departDate: `2099-01-${String(index + 3).padStart(2, '0')}` }));
  const luminance = hex => {
    const rgb = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  };
  for (const key of Object.keys(fixture().exports.THEMES)) {
    const f = fixture(trips, key), rows = legendRows(f);
    assert.equal(rows.length, 6);
    assert.ok(rows.some(row => f.texts(row).some(text => text.includes('其他'))));
    assert.ok(rows.some(row => f.texts(row).some(text => text.includes('未填出发站'))));
    assert.equal(rows.reduce((sum, row) => sum + Number(f.texts(row).at(-1).split(' ')[0]), 0), trips.length);
    const colors = rows.map(row => f.nodes(row).find(node => node.type === 'RoundedRectangle').props.fill);
    assert.equal(new Set(colors).size, 6);
    for (const color of colors) {
      const values = [luminance(color), luminance(f.detailElement.props.theme.cardTop)].sort((a, b) => b - a);
      assert.ok((values[0] + 0.05) / (values[1] + 0.05) >= 3, `${key} series must be visible on its themed surface`);
    }
    for (const column of chartColumns(f)) {
      const segments = f.nodes(column).filter(node => node.type === 'Rectangle');
      assert.ok(Math.abs(segments.reduce((sum, bar) => sum + bar.props.frame.height, 0) - Number(f.texts(column)[0]) / Math.max(...chartColumns(f).map(column => Number(f.texts(column)[0]))) * 122) < 1e-8);
    }
  }
});

test('duration selector uses actual minutes, stable categories and colors, with known coverage and weekly averages', async () => {
  const trips = [trip('a', { departDate: '2099-01-03', durationMin: 60 }),
    trip('b', { departDate: '2099-01-10', durationMin: 180, fromPlace: '测试丙' }),
    trip('c', { departDate: '2099-01-11', durationMin: 0, fromPlace: '测试丁' })];
  const f = fixture(trips);
  const before = legendRows(f).map(row => [row.props.key, f.nodes(row).find(n => n.type === 'RoundedRectangle').props.fill]);
  await f.choose('图表：', '累计时长');
  expandPeriods(f);
  assert.equal(f.sheets.at(-1).title, '选择图表指标');
  visible(f.detail, '图表：累计时长', '累计时长 · 单位：分钟', '图示 3 次行程', '2 次 · 3时 · 3时');
  assert.ok(f.detail.texts().some(text => text.includes('已知 2 次 / 3 次，缺少 1 次')));
  assert.deepEqual(legendRows(f).map(row => [row.props.key, f.nodes(row).find(n => n.type === 'RoundedRectangle').props.fill]), before);
  const expected = f.exports.archiveTrendTimeline(trips, { trendDays: 90, today: '2099-01-31' }, 'departure');
  for (const column of chartColumns(f)) {
    const month = expected.periods.find(period => period.key === column.props.key);
    const bars = f.nodes(column).filter(node => node.type === 'Rectangle');
    assert.equal(bars.length, month.segments.filter(segment => segment.minutes > 0).length);
    assert.ok(Math.abs(bars.reduce((sum, bar) => sum + bar.props.frame.height, 0) - month.totalMinutes / 180 * 122) < 1e-8);
  }
  assert.ok(legendRows(f).some(row => f.texts(row).at(-1) === '—'), 'unknown duration is disclosed rather than shown as zero');
  await f.choose('图表：', '出行次数');
  visible(f.detail, '总次数 · 单位：次');
  statistic(f, '累计行程', '3 次');
});
test('duration-only missing data and pure content fallback remain truthful', async () => {
  const f = fixture([trip('unknown-duration', { durationMin: 0 })]);
  await f.choose('图表：', '累计时长');
  expandPeriods(f);
  visible(f.detail, '暂无可用时长', '图示 1 次行程', '1 次 · — · —');
  assert.equal(chartColumns(f).length, 0);
  assert.ok(f.detail.texts().some(text => text.includes('已知 0 次 / 1 次，缺少 1 次')));
  const missingDetail = f.detail.nodes().find(node => node.type === 'HStack' && node.props.key?.startsWith('detail-') && node.props.accessibilityLabel?.includes('：1 次'));
  assert.ok(missingDetail.props.accessibilityLabel.includes('暂无可用时长'));
  assert.equal(missingDetail.props.accessibilityLabel.includes('累计 0 分钟'), false, 'unknown duration must stay unknown in spoken weekly details');
  const pure = f.mount({ type: f.exports.TripStatisticsContent, props: {
    insights: f.exports.archiveInsights([trip('pure')], { trendMonths: 3 }),
    theme: f.exports.THEMES.ticket, measure: 'duration',
  } }, true);
  visible(pure, '累计时长 · 单位：分钟', '1时');
  assert.ok(pure.nodes().some(node => node.type === 'Rectangle' && node.props.frame?.height === 122));
});
test('recent 30 day weekly UI clips rolling boundaries, keeps zero weeks, and scopes the overview', async () => {
  const trips = [
    trip('before', { departDate: '2098-12-31' }), trip('future', { departDate: '2099-02-01' }),
    trip('window-first', { departDate: '2099-01-02' }),
    trip('window-sunday', { departDate: '2099-01-04', mode: 'flight', durationMin: 120 }),
    trip('window-monday', { departDate: '2099-01-05' }),
    trip('window-last', { departDate: '2099-01-31', durationMin: 0 }),
  ];
  const f = fixture(trips);
  await f.choose('趋势范围：', '最近 30 日');
  expandPeriods(f);
  const ranking = rankedNames(f);
  assert.deepEqual(Array.from(f.sheets.at(-1).actions, item => item.label), ['最近 30 日', '最近 90 日', '12 个月']);
  visible(f.detail, '周度趋势', '周度明细', '趋势范围：最近 30 日', '图示 4 次行程',
    '01/02–01/04', '01/05–01/11', '01/12–01/18', '01/19–01/25', '01/26–01/31');
  assert.deepEqual(chartColumns(f).map(column => column.props.key), ['2099-01-02', '2099-01-05', '2099-01-12', '2099-01-19', '2099-01-26']);
  assert.deepEqual(chartColumns(f).map(column => Number(f.texts(column)[0])), [2, 1, 0, 0, 1]);
  assert.ok(f.detail.texts().some(text => text.startsWith('2099-01-02 — 2099-01-31。')));
  assert.ok(f.detail.texts().some(text => text.startsWith('最多出行：2099-01-02 至 2099-01-04')));
  for (const [index, column] of chartColumns(f).entries()) {
    const ends = ['04', '11', '18', '25', '31'];
    assert.ok(column.props.accessibilityLabel.startsWith(`${column.props.key} 至 2099-01-${ends[index]}：`));
    const detail = f.detail.nodes().find(node => node.props.key === `detail-${column.props.key}`);
    assert.ok(detail.props.accessibilityLabel.startsWith(`${column.props.key} 至 2099-01-${ends[index]}：`));
    const bars = f.nodes(column).filter(node => node.type === 'Rectangle');
    assert.equal(bars.reduce((sum, bar) => sum + bar.props.frame.height, 0), [122, 61, 0, 0, 61][index]);
    assert.equal(f.texts(column).at(-1), column.props.key.slice(5).replace('-', '/'), '30-day charts label every week');
  }
  statistic(f, '累计行程', '4 次');
  assert.deepEqual(rankedNames(f), ranking);
  await f.choose('图表：', '累计时长');
  visible(f.detail, '图示 4 次行程', '2 次 · 3时 · 1时30分');
  assert.ok(f.detail.texts().some(text => text.includes('已知 3 次 / 4 次，缺少 1 次')));
  assert.deepEqual(chartColumns(f).map(column => f.nodes(column).filter(node => node.type === 'Rectangle').reduce((sum, bar) => sum + bar.props.frame.height, 0)), [122, 60 / 180 * 122, 0, 0, 0]);
  await f.choose('年份：', '2099 年');
  statistic(f, '累计行程', '4 次');
  await f.choose('出行方式：', '航班');
  visible(f.detail, '图示 1 次行程');
  statistic(f, '累计行程', '1 次');
  assert.equal(chartColumns(f).length, 5);
  await f.choose('趋势范围：', '12 个月');
  visible(f.detail, '月度趋势', '月度明细');
  assert.equal(chartColumns(f).length, 12);
});
test('cross-year weekly chart exposes clipped dates and legacy monthly breakdown stays compatible', () => {
  const f = fixture();
  expandPeriods(f);
  const columns = chartColumns(f);
  assert.equal(columns.length, 13);
  assert.ok(columns[0].props.accessibilityLabel.startsWith('2098-11-03 至 2098-11-09：0 次'));
  assert.ok(columns[8].props.accessibilityLabel.startsWith('2098-12-29 至 2099-01-04：2 次'));
  assert.ok(columns.at(-1).props.accessibilityLabel.startsWith('2099-01-26 至 2099-01-31：0 次'));
  assert.deepEqual(columns.map(column => f.texts(column).at(-1)), ['11/03', '', '11/17', '', '12/01', '', '12/15', '', '12/29', '', '01/12', '', '01/26']);
  visible(f.detail, '11/03–11/09', '12/29–01/04', '01/26–01/31');
  assert.ok(f.detail.texts().some(text => text.startsWith('2098-11-03 — 2099-01-31。')));
  const trips = [trip('legacy')];
  const pure = f.mount({ type: f.exports.TripStatisticsContent, props: {
    insights: f.exports.archiveInsights(trips, { trendMonths: 3 }),
    breakdown: f.exports.archiveTrendBreakdown(trips, { trendMonths: 3 }, 'departure'),
    theme: f.exports.THEMES.ticket, measure: 'duration',
  } }, true);
  visible(pure, '月度趋势', '月度明细', '1 次 · 1时 · 1时');
  assert.equal(pure.nodes().filter(node => node.type === 'VStack' && /^\d{4}-\d\d$/.test(node.props.key || '')).length, 3);
});
test('actual 30 and 90 day switches scope all statistics and exclude future records while 12 months stays monthly', async () => {
  const trips = [
    trip('today', { departDate: '2099-01-31', durationMin: 30, fromPlace: '今日甲', toPlace: '今日乙' }),
    trip('thirty', { departDate: '2099-01-02', durationMin: 60, fromPlace: '三十甲', toPlace: '三十乙' }),
    trip('ninety', { departDate: '2098-12-31', durationMin: 90, fromPlace: '九十甲', toPlace: '九十乙' }),
    trip('outside', { departDate: '2098-11-02', durationMin: 120, fromPlace: '窗口外甲', toPlace: '窗口外乙' }),
    trip('future', { departDate: '2099-02-01', durationMin: 150, fromPlace: '未来甲', toPlace: '未来乙' }),
  ];
  const f = fixture(trips);
  expandMore(f);
  const routeText = () => f.texts(statsBlock(f, '常用路线')).join('|');
  visible(f.detail, '趋势范围：最近 90 日', '图示 3 次行程', '2098-11-03 — 2099-01-31。');
  statistic(f, '累计行程', '3 次'); statistic(f, '累计时长', '3 小时'); statistic(f, '最长行程', '1 小时 30 分钟');
  statistic(f, '出行天数', '3 天');
  visible(f.detail, '已知时长 3 次 · 缺少时长 0 次');
  assert.ok(f.detail.texts().some(text => text.includes('最近 90 日为包含今天的滚动窗口') && text.includes('未来及窗口外行程均不计入本页任何统计')));
  assert.equal(routeText().includes('窗口外甲'), false); assert.equal(routeText().includes('未来甲'), false);
  await f.choose('趋势范围：', '最近 30 日');
  visible(f.detail, '趋势范围：最近 30 日', '图示 2 次行程', '2099-01-02 — 2099-01-31。');
  statistic(f, '累计行程', '2 次'); statistic(f, '累计时长', '1 小时 30 分钟'); statistic(f, '最长行程', '1 小时');
  statistic(f, '出行天数', '2 天');
  visible(f.detail, '已知时长 2 次 · 缺少时长 0 次');
  assert.equal(routeText().includes('九十甲'), false); assert.equal(routeText().includes('未来甲'), false);
  await f.choose('趋势范围：', '12 个月');
  visible(f.detail, '月度趋势', '月度明细', '趋势范围：12 个月', '图示 5 次行程');
  statistic(f, '累计行程', '5 次'); statistic(f, '累计时长', '7 小时 30 分钟'); statistic(f, '最长行程', '2 小时 30 分钟');
  visible(f.detail, '已知时长 5 次 · 缺少时长 0 次');
  assert.equal(chartColumns(f).length, 12);
  assert.ok(routeText().includes('窗口外甲') && routeText().includes('未来甲'));
  assert.ok(f.detail.texts().some(text => text.includes('包含手动归档的未来行程')));
});
test('rolling charts use exact deterministic dates and retain zero-height weeks with range-specific axes', async () => {
  const f = fixture([trip('last', { departDate: '2099-01-31' })]);
  const expected90 = ['2098-11-03', '2098-11-10', '2098-11-17', '2098-11-24', '2098-12-01', '2098-12-08', '2098-12-15', '2098-12-22', '2098-12-29', '2099-01-05', '2099-01-12', '2099-01-19', '2099-01-26'];
  assert.deepEqual(chartColumns(f).map(column => column.props.key), expected90);
  assert.deepEqual(chartColumns(f).map(column => Number(f.texts(column)[0])), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(chartColumns(f).map(column => f.texts(column).at(-1)), ['11/03', '', '11/17', '', '12/01', '', '12/15', '', '12/29', '', '01/12', '', '01/26']);
  for (const [index, column] of chartColumns(f).entries()) {
    const bar = column.props.children.flat(Infinity)[1].props.children.flat(Infinity)[0];
    assert.equal(bar.props.frame.height, index === 12 ? 122 : 0);
    assert.equal(bar.props.frame.width, 10);
    const axis = column.props.children.flat(Infinity)[2];
    assert.equal(axis.props.font, 9); assert.equal(axis.props.frame.width, 30);
  }
  expandPeriods(f);
  let details = f.nodes(trendBlock(f)).filter(node => node.props.key?.startsWith('detail-'));
  assert.equal(details.length, 13);
  assert.ok(details[0].props.accessibilityLabel.startsWith('2098-11-03 至 2098-11-09：0 次'));
  assert.ok(details.at(-1).props.accessibilityLabel.startsWith('2099-01-26 至 2099-01-31：1 次'));
  await f.choose('趋势范围：', '最近 30 日');
  const expected30 = ['2099-01-02', '2099-01-05', '2099-01-12', '2099-01-19', '2099-01-26'];
  assert.deepEqual(chartColumns(f).map(column => column.props.key), expected30);
  assert.deepEqual(chartColumns(f).map(column => Number(f.texts(column)[0])), [0, 0, 0, 0, 1]);
  assert.deepEqual(chartColumns(f).map(column => f.texts(column).at(-1)), ['01/02', '01/05', '01/12', '01/19', '01/26']);
  for (const [index, column] of chartColumns(f).entries()) {
    const bar = column.props.children.flat(Infinity)[1].props.children.flat(Infinity)[0];
    assert.equal(bar.props.frame.height, index === 4 ? 122 : 0);
    assert.equal(bar.props.frame.width, 16);
    const axis = column.props.children.flat(Infinity)[2];
    assert.equal(axis.props.font, 10); assert.equal(axis.props.frame.width, undefined);
  }
  details = f.nodes(trendBlock(f)).filter(node => node.props.key?.startsWith('detail-'));
  assert.equal(details.length, 5);
  assert.ok(details[0].props.accessibilityLabel.startsWith('2099-01-02 至 2099-01-04：0 次'));
  assert.ok(details.at(-1).props.accessibilityLabel.startsWith('2099-01-26 至 2099-01-31：1 次'));
});
test('statistics default to three period rows and expandable secondary analysis without changing values', async () => {
  const f = fixture();
  for (const title of ['时长统计', '数据完整度', '统计说明']) {
    assert.equal(f.detail.texts().includes(title), false, `${title} must be collapsed by default`);
  }
  const more = f.detail.nodes().find(node => node.type === 'Toggle' && node.props.title === '时长、完整度与统计说明');
  assert.equal(more.props.value, false);
  const periodToggle = f.detail.nodes().find(node => node.type === 'Toggle' && node.props.title === '展开全部 13 周');
  assert.equal(periodToggle.props.value, false);
  const detailRows = () => f.nodes(trendBlock(f)).filter(node => node.props.key?.startsWith('detail-'));
  assert.equal(detailRows().length, 3, 'default weekly detail must be limited to the latest three periods');
  expandPeriods(f);
  assert.equal(detailRows().length, 13, 'expansion must restore every weekly period');
  assert.equal(f.detail.nodes().find(node => node.type === 'Toggle' && node.props.title === '收起明细').props.value, true);
  expandMore(f);
  for (const title of ['时长统计', '数据完整度', '统计说明']) statsBlock(f, title);
  statistic(f, '平均每次', '1 小时 30 分钟');
  statistic(f, '最长行程', '2 小时');
  const collapse = f.detail.nodes().find(node => node.type === 'Toggle' && node.props.title === '收起明细');
  collapse.props.onChanged(false); f.detail.render();
  assert.equal(detailRows().length, 3, 'collapsing again restores the compact default without changing data');
  await f.choose('趋势范围：', '12 个月');
  assert.equal(detailRows().length, 3, 'monthly details use the same compact default');
  expandPeriods(f);
  assert.equal(detailRows().length, 12, 'the monthly expansion restores all twelve months');
  statistic(f, '累计行程', '3 次');
  statistic(f, '累计时长', '3 小时 30 分钟');
});

test('native toggle titles explicitly use readable theme ink across all eight themes', () => {
  const luminance = hex => {
    const values = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
  };
  let minimum = Infinity;
  for (const themeKey of Object.keys(fixture().exports.THEMES)) {
    const f = fixture(records(), themeKey), theme = f.exports.THEMES[themeKey];
    const toggles = f.detail.nodes().filter(node => node.type === 'Toggle');
    assert.equal(toggles.length, 2, `${themeKey} must expose both expansion toggles`);
    for (const toggle of toggles) {
      assert.equal(toggle.props.foregroundStyle, theme.ink, `${themeKey} toggle title must not inherit an unreadable default`);
    }
    const contrast = (Math.max(luminance(theme.ink), luminance(theme.cardTop)) + 0.05) /
      (Math.min(luminance(theme.ink), luminance(theme.cardTop)) + 0.05);
    assert.ok(contrast >= 4.5, `${themeKey} body text contrast ${contrast.toFixed(2)}:1`);
    minimum = Math.min(minimum, contrast);
  }
  console.log(`Toggle title minimum contrast: ${minimum.toFixed(2)}:1`);
});

test('filter control labels stay readable across all theme and accent combinations', () => {
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const luminance = values => {
    const linear = values.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const catalog = fixture();
  let minimum = Infinity, worst = '';
  for (const themeKey of Object.keys(catalog.exports.THEMES)) {
    for (const accentKey of Object.keys(catalog.exports.ACCENTS)) {
      const f = fixture(records(), themeKey, accentKey), theme = f.detailElement.props.theme;
      const buttons = f.detail.nodes().filter(node => node.type === 'Button' && node.props.buttonStyle === 'plain');
      assert.equal(buttons.length, 7, 'year, mode, range, dimension, measure, place-metric and recalculation controls must all be present');
      for (const button of buttons) {
        const label = f.nodes(button).find(node => node.type === 'Text' && node.props.foregroundStyle === theme.ink);
        assert.ok(label, `${themeKey}/${accentKey} must use the theme body color for its control label`);
        const soft = button.props.background?.props.fill.match(/[\d.]+/g).map(Number);
        const background = soft
          ? soft.slice(0, 3).map((value, index) => value * soft[3] + rgb(theme.cardTop)[index] * (1 - soft[3]))
          : rgb(theme.cardTop);
        const ratio = (Math.max(luminance(rgb(theme.ink)), luminance(background)) + 0.05) /
          (Math.min(luminance(rgb(theme.ink)), luminance(background)) + 0.05);
        if (ratio < minimum) { minimum = ratio; worst = `${themeKey}/${accentKey}`; }
        assert.ok(ratio >= 4.5, `${themeKey}/${accentKey} control label contrast ${ratio.toFixed(2)}:1`);
      }
    }
  }
  console.log(`Filter control minimum contrast: ${minimum.toFixed(2)}:1 (${worst})`);
});

test('rail and flight symbols stay distinct in filters, trends, mode summaries, places and routes', async () => {
  const f = fixture();
  assertModeSymbol(f, statsBlock(f, '出行方式'), 'tram.fill', '火车');
  assertModeSymbol(f, statsBlock(f, '出行方式'), 'airplane.departure', '航班');
  assertModeSymbol(f, statsBlock(f, '周度趋势'), 'tram.fill', '测试甲 · 火车');
  assertModeSymbol(f, statsBlock(f, '周度趋势'), 'airplane.departure', '测试机场甲 · 航班');
  assertModeSymbol(f, statsBlock(f, '常用车站与机场'), 'tram.fill', '火车 · 出发');
  assertModeSymbol(f, statsBlock(f, '常用车站与机场'), 'airplane.departure', '航班 · 出发');
  assertModeSymbol(f, statsBlock(f, '常用路线'), 'tram.fill', '火车 · 已知累计');
  assertModeSymbol(f, statsBlock(f, '常用路线'), 'airplane.departure', '航班 · 已知累计');
  const filter = () => f.detail.nodes().find(node => node.type === 'Button' && f.texts(node).some(text => text.startsWith('出行方式：')));
  assert.ok(f.nodes(filter()).some(node => node.type === 'Image' && node.props.systemName === 'square.stack.3d.up'));
  await f.choose('出行方式：', '航班');
  assert.ok(f.texts(filter()).includes('出行方式：航班'));
  assert.ok(f.nodes(filter()).some(node => node.type === 'Image' && node.props.systemName === 'airplane.departure'));
  await f.choose('出行方式：', '火车');
  assert.ok(f.texts(filter()).includes('出行方式：火车'));
  assert.ok(f.nodes(filter()).some(node => node.type === 'Image' && node.props.systemName === 'tram.fill'));
});

test('airport aliases unify in the UI and manual recalculation refreshes records without rewriting them', () => {
  const trips = [
    trip('outbound', { mode: 'flight', fromPlace: '北京大兴', toPlace: '深圳宝安T3', terminal: 'T3' }),
    trip('return', { mode: 'flight', fromPlace: '深圳宝安 T3', toPlace: '北京首都国际机场', terminal: 'T2' }),
  ];
  const f = fixture(trips);
  const places = f.texts(statsBlock(f, '常用车站与机场'));
  assert.equal(places.filter(text => text === '深圳宝安').length, 1, 'only one normalized Shenzhen airport row should render');
  assert.equal(places.filter(text => text === '深圳宝安 T3' || text === '深圳宝安T3').length, 0);
  assert.ok(places.some(text => text.includes('出发 1 次 · 到达 1 次')));
  assert.ok(f.detail.texts().some(text => text.includes('3 处')));
  let refreshCount = 0;
  const props = { theme: f.exports.THEMES.ticket, records: trips, onRefresh: () => {
    refreshCount += 1;
    props.records = f.storage.get('rail.trips');
  } };
  const page = f.mount({ type: f.exports.TripStatisticsPage, props }, true);
  const button = page.nodes().find(node => node.type === 'Button' && f.texts(node).includes('重新计算统计'));
  assert.ok(button, 'manual recalculation control must be available');
  const before = JSON.stringify(f.storage.get('rail.trips'));
  f.storage.get('rail.trips')[0].fromPlace = '北京首都';
  button.props.action();
  page.render();
  assert.equal(refreshCount, 1);
  assert.ok(page.texts().includes('已重新计算 2 条行程'));
  assert.ok(page.texts().includes('北京首都'));
  assert.equal(JSON.stringify(f.storage.get('rail.trips').filter((_, index) => index === 1)), JSON.stringify([trips[1]]), 'button must not rewrite trip records');
  assert.equal(JSON.parse(before)[1].terminal, 'T2', 'terminal metadata remains intact');
});

test('statistics Tab receives live parent records and standalone props honor title and optional close', () => {
  const f = fixture();
  const tab = f.home.nodes().find(node => node.type === 'Tab' && node.props.value === 'statistics');
  assert.ok(tab, 'home contains an independent statistics Tab');
  assert.equal(tab.props.title, '统计');
  assert.equal(tab.props.systemImage, 'chart.bar.xaxis');
  const element = f.nodes(tab).find(node => node.type === f.exports.TripStatisticsPage);
  assert.ok(element && Array.isArray(element.props.records), 'Tab supplies live records');
  let closed = 0;
  const props = { theme: f.exports.THEMES.ticket, records: [trip('live')], title: '测试统计', onClose: () => closed++ };
  const page = f.mount({ type: f.exports.TripStatisticsPage, props }, true);
  assert.equal(page.tree.props.navigationTitle, '测试统计');
  page.tree.props.toolbar.cancellationAction.props.action();
  assert.equal(closed, 1);
  props.records = [];
  page.render();
  visible(page, '0 次', '暂无时长');
  delete props.onClose;
  page.render();
  assert.equal(page.tree.props.toolbar, undefined);
  assert.equal(f.storage.get('rail.trips').length, records().length, 'supplied records do not mutate storage');
});

(async () => {
  const result = await esbuild.build({
    stdin: { contents: 'import "./index"; export { TripStatisticsPage, TripStatisticsContent } from "./components/trip-statistics"; export { THEMES, ACCENTS } from "./services/theme"; export { archiveInsights, archiveTrendBreakdown, archiveTrendTimeline } from "./services/statistics";', resolveDir: ROOT, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['scripting'],
    jsxFactory: '__jsx', jsxFragment: '__Fragment', logLevel: 'silent',
  });
  assert.equal(result.warnings.length, 0);
  bundled = result.outputFiles[0].text;
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  console.log(`${tests.length - failed}/${tests.length} statistics UI groups passed`);
  process.exitCode = failed ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; });
