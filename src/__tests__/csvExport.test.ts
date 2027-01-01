import { describe, it, expect } from 'vitest'

import { escapeCsv, toCsvRow, metricsCsv } from '@/services/csvExport'

it('keeps signed numbers and neutralizes formulas in imported IDs', () => {
  expect(toCsvRow(['  =SUM(A1)',-1,'a\rb'])).toBe("'  =SUM(A1),-1,\"a\rb\"")
})

it('keeps zero delay distinct from a missing sample', async () => {
  const blob = metricsCsv({projectId:'demo', projectVersion:2, windowEnd:10}, {
    segmentMetrics:[], laneMetrics:[], intersectionLos:[{ nodeId:'cross', averageDelay:0, grade:'A',
      throughput:720, queueLength:0, sampleCount:1, approachDelays:[], updatedAt:0 }],
  })
  expect(await blob.text()).toContain('demo,2,5,10,路口,cross,,720,,,0,A,,,,0,,,1')
})

it('D107 derives signal grades from delay without rewriting historical details', async () => {
  const node = { nodeId:'cross', sampleCount:2, averageDelay:12, grade:'A' as const,
    throughput:1440, queueLength:0, approachDelays:[], updatedAt:0 }
  const road = { segmentId:'road', avgSpeed:5, density:1, volume:1440, volumeCapacity:.8,
    peakLaneRatio:.8, delay:12, los:'A' as const, updatedAt:0 }
  const blob = metricsCsv({projectId:'demo', projectVersion:2, windowEnd:5}, {
    segmentMetrics:[road,{...road,segmentId:'empty',delay:null}], laneMetrics:[],
    intersectionLos:[node,{...node,nodeId:'none',sampleCount:0}],
  })
  const csv = await blob.text()
  expect(csv).toContain('路口,cross,,1440,,,12,B,')
  expect(csv).toContain('路段,road,5,1440,,1,12,B,')
  expect(csv).not.toContain(',A,')
  expect(csv).not.toContain('路口,none,,1440,,,12')
  expect(node.grade).toBe('A')
  expect(road.los).toBe('A')
})

describe('escapeCsv', () => {
  it('returns plain string unchanged', () => {
    expect(escapeCsv('hello')).toBe('hello')
  })

  it('returns number as string', () => {
    expect(escapeCsv(42)).toBe('42')
  })

  it('escapes strings containing commas', () => {
    expect(escapeCsv('a,b')).toBe('"a,b"')
  })

  it('escapes strings containing double quotes', () => {
    expect(escapeCsv('say "hello"')).toBe('"say ""hello"""')
  })

  it('escapes strings containing newlines', () => {
    expect(escapeCsv('line1\nline2')).toBe('"line1\nline2"')
  })

  it('escapes strings with all special characters', () => {
    expect(escapeCsv('a,"b",c\nd')).toBe('"a,""b"",c\nd"')
  })

  it('handles null values', () => {
    expect(escapeCsv(null)).toBe('')
  })

  it('handles undefined values', () => {
    expect(escapeCsv(undefined)).toBe('')
  })

  it('handles empty string', () => {
    expect(escapeCsv('')).toBe('')
  })

  it('handles boolean values', () => {
    expect(escapeCsv(true)).toBe('true')
    expect(escapeCsv(false)).toBe('false')
  })

  it('handles zero', () => {
    expect(escapeCsv(0)).toBe('0')
  })

  it('does not escape strings without special characters', () => {
    expect(escapeCsv('normal-text_123')).toBe('normal-text_123')
  })

  it('handles Chinese characters without escaping', () => {
    expect(escapeCsv('交叉口A')).toBe('交叉口A')
  })

  it('escapes single double quote', () => {
    expect(escapeCsv('"')).toBe('""""')
  })
})

describe('toCsvRow', () => {
  it('joins values with commas', () => {
    expect(toCsvRow(['a', 'b', 'c'])).toBe('a,b,c')
  })

  it('handles single value', () => {
    expect(toCsvRow(['hello'])).toBe('hello')
  })

  it('handles empty array', () => {
    expect(toCsvRow([])).toBe('')
  })

  it('handles mixed types', () => {
    expect(toCsvRow(['text', 42, null, true])).toBe('text,42,,true')
  })

  it('escapes individual fields independently', () => {
    expect(toCsvRow(['normal', 'has,comma', 'plain'])).toBe('normal,"has,comma",plain')
  })

  it('handles all fields needing escaping', () => {
    expect(toCsvRow(['a,b', 'c"d', 'e\nf'])).toBe('"a,b","c""d","e\nf"')
  })

  it('preserves numeric precision in row', () => {
    expect(toCsvRow([3.14159, 2.71828])).toBe('3.14159,2.71828')
  })

  it('handles realistic CSV header row', () => {
    const header = toCsvRow(['segmentId', 'avgSpeed(m/s)', 'density(veh/km)', 'volume(veh/hr)'])
    expect(header).toBe('segmentId,avgSpeed(m/s),density(veh/km),volume(veh/hr)')
  })
})
