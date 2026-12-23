// The mod's state, read and written here only: the engine's scan reads each
// value's plugin and key where the atom is written, in the file that uses it.

import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { CiFollow, CiWatch, EndedRun } from '../types'
import { EMPTY_WATCH } from './runs'

type $ = EngineInterface

// Change a tag when its value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const follows = atom({ plugin: 'ci-watch', key: 'follows' } as const, [] as CiFollow[], { shape: 'follows-1' })
const latest = atom({ plugin: 'ci-watch', key: 'latest' } as const, [] as EndedRun[], { shape: 'latest-1' })
const watch = atom({ plugin: 'ci-watch', key: 'watch' } as const, EMPTY_WATCH, { shape: 'watch-2' })

export function readFollows($: $) {
  return read($, follows)
}

export function readLatest($: $) {
  return read($, latest)
}

export function readWatch($: $) {
  return read($, watch)
}

export async function updateFollows($: $, fn: (list: CiFollow[]) => CiFollow[]) {
  await update($, follows, fn)
}

export async function updateLatest($: $, fn: (list: EndedRun[]) => EndedRun[]) {
  await update($, latest, fn)
}

export async function updateWatch($: $, fn: (w: CiWatch) => CiWatch) {
  await update($, watch, fn)
}
