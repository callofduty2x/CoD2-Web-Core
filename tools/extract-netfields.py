#!/usr/bin/env python3
"""Extract the network field tables, the message Huffman frequencies and the entity event names from a
Call of Duty 2 binary.

The game describes every delta-compressed network struct with an array of

    typedef struct { const char *name; int offset; int bits; } netField_t;

(entityState_t, archivedEntity_t, clientState_t, playerState_t, objective_t, hudelem_t) and builds the
message Huffman tree from a table of 256 byte frequencies (`msg_hData`). This script finds those arrays in
the binary itself and writes them as TypeScript for `@cod2-web/net`.

Usage:
    python tools/extract-netfields.py "<game folder>/CoD2MP_s.exe" [cod2_lnxded] [-o packages/net/src/netfields-data.ts]

The first binary is the source of the output. Every further binary is parsed the same way and compared
table by table (the Windows client CoD2MP_s.exe 1.3 and the Linux dedicated server cod2_lnxded 1.3 must
agree, since they talk to each other).

Plain Python 3, no extra packages: the PE / ELF32 headers are parsed here.

How the tables are found (no hardcoded addresses):
  * netField_t arrays: every 4-byte aligned run of at least 4 consecutive 12-byte records whose first word
    points into the image at a NUL-terminated identifier ("pos.trBase[0]", "eType", "commandTime" ...), whose
    offset is a small multiple of 4 and whose bit count is in -100 .. 32. A run is named by the fields it
    contains (eType -> entityState, commandTime -> playerState, ...).
  * msg_hData: the 256 int32 frequencies of the Quake 3 lineage: a 4-byte aligned run of 256 non-negative
    values whose first value (the frequency of byte 0) is the largest, between 100000 and 2^20, and more than
    1/16 of the sum (byte 0 dominates network data).
  * entity event names: the game's debug table `eventnames[]` - a run of pointers to "EV_..." strings that
    starts with "EV_NONE"; the index of a name is the event number (entityState_t.eType = ET_EVENTS + event).
"""

import re
import struct
import sys
from pathlib import Path


class Image:
    """A loaded executable: maps virtual addresses to file bytes."""

    def __init__(self, path):
        self.path = Path(path)
        self.data = self.path.read_bytes()
        self.segments = []  # (vaddr, size, file_offset, file_size, is_code)
        if self.data[:2] == b'MZ':
            self.kind = 'PE'
            self._parse_pe()
        elif self.data[:4] == b'\x7fELF':
            self.kind = 'ELF'
            self._parse_elf()
        else:
            raise SystemExit(f'{path}: neither PE nor ELF')

    def _parse_pe(self):
        d = self.data
        pe = struct.unpack_from('<I', d, 0x3C)[0]
        if d[pe:pe + 4] != b'PE\0\0':
            raise SystemExit('bad PE signature')
        machine, nsec = struct.unpack_from('<HH', d, pe + 4)
        if machine != 0x14C:
            raise SystemExit('not an i386 PE')
        opt_size = struct.unpack_from('<H', d, pe + 20)[0]
        opt = pe + 24
        self.image_base = struct.unpack_from('<I', d, opt + 28)[0]
        sec = opt + opt_size
        for i in range(nsec):
            name, vsize, va, rsize, raw = struct.unpack_from('<8sIIII', d, sec + i * 40)
            chars = struct.unpack_from('<I', d, sec + i * 40 + 36)[0]
            self.segments.append((self.image_base + va, max(vsize, rsize), raw, rsize, bool(chars & 0x20)))

    def _parse_elf(self):
        d = self.data
        if d[4] != 1 or d[5] != 1:
            raise SystemExit('only little-endian ELF32 is supported')
        phoff = struct.unpack_from('<I', d, 28)[0]
        phentsize, phnum = struct.unpack_from('<HH', d, 42)
        self.image_base = None
        for i in range(phnum):
            p_type, p_offset, p_vaddr, _p_paddr, p_filesz, p_memsz, p_flags = struct.unpack_from('<7I', d, phoff + i * phentsize)
            if p_type == 1:  # PT_LOAD
                if self.image_base is None:
                    self.image_base = p_vaddr
                self.segments.append((p_vaddr, p_memsz, p_offset, p_filesz, bool(p_flags & 1)))

    def offset(self, va):
        """File offset of a virtual address, or None when it is not backed by the file."""
        for vaddr, size, off, fsize, _code in self.segments:
            if vaddr <= va < vaddr + min(size, fsize):
                return off + va - vaddr
        return None

    def cstring(self, va, limit=64):
        off = self.offset(va)
        if off is None:
            return None
        end = self.data.find(b'\0', off, off + limit)
        if end < 0:
            return None
        return self.data[off:end].decode('latin-1')

    def data_ranges(self):
        """File ranges of all file-backed segments (the ELF keeps .rodata in its executable segment)."""
        for vaddr, _size, off, fsize, _code in self.segments:
            if fsize > 0:
                yield vaddr, off, fsize

    def code_ranges(self):
        for vaddr, _size, off, fsize, code in self.segments:
            if code and fsize > 0:
                yield vaddr, off, fsize


FIELD_NAME = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*(\[[0-9]+\])?(\.[A-Za-z_][A-Za-z0-9_]*(\[[0-9]+\])?)*$')


def field_at(img, off):
    if off + 12 > len(img.data):
        return None
    ptr, ofs, bits = struct.unpack_from('<Iii', img.data, off)
    if not (0 <= ofs < 0x10000) or ofs % 4 != 0 or not (-100 <= bits <= 32):
        return None
    name = img.cstring(ptr)
    if not name or not FIELD_NAME.match(name):
        return None
    return name, ofs, bits


def find_netfield_tables(img):
    runs = []
    for vaddr, start, size in img.data_ranges():
        off = start
        end = start + size - 12
        while off <= end:
            run = []
            o = off
            while o <= end:
                f = field_at(img, o)
                if not f:
                    break
                run.append(f)
                o += 12
            if len(run) >= 4:
                runs.append((vaddr + off - start, run))
                off = o
            else:
                off += 4
    return split_runs(img, runs)


def split_runs(img, runs):
    """Split runs of records into the separate arrays.

    The Windows exe stores several netField_t arrays back to back, so one run can hold more than one table.
    A table starts at a record the code refers to: count, for every record, the 32-bit immediates in the code
    sections that point at it (at the record, its offset or its bits word: `push table`, `lea [ecx*4+table+4]`,
    `mov edx, &table[0].bits` ...). A record referenced at least twice starts a table; single references are
    code touching one particular field (e.g. `&playerStateFields[1]`) and are ignored.
    """
    targets = {}
    for addr, run in runs:
        for i in range(len(run)):
            for k in (0, 4, 8):
                targets[addr + 12 * i + k] = (addr, i)
    refs = {}
    for _vaddr, off, fsize in img.code_ranges():
        code = img.data[off:off + fsize]
        for j in range(fsize - 3):
            t = targets.get(struct.unpack_from('<I', code, j)[0])
            if t:
                refs[t] = refs.get(t, 0) + 1
    tables = []
    for addr, run in runs:
        starts = sorted({0} | {i for (a, i), n in refs.items() if a == addr and n >= 2})
        for s, e in zip(starts, starts[1:] + [len(run)]):
            tables.append((addr + 12 * s, run[s:e]))
    return tables


TABLE_KEYS = [
    # (table name, a field it must have, another field it must have, a field it must not have)
    ('entityStateFields', 'eType', 'pos.trBase[0]', 'absmin[0]'),
    ('archivedEntityFields', 'svFlags', 'absmin[0]', None),
    ('clientStateFields', 'attachModelIndex[0]', 'team', None),
    ('playerStateFields', 'commandTime', 'pm_type', None),
    ('objectiveFields', 'teamNum', 'icon', None),
    ('hudElemFields', 'fontScale', 'alignScreen', None),
]


def classify(runs):
    tables = {}
    for addr, run in runs:
        names = [f[0] for f in run]
        if len(set(names)) != len(names):
            continue  # one array never names a field twice
        for table, key, other, absent in TABLE_KEYS:
            if key in names and other in names and absent not in names:
                if table in tables:
                    raise SystemExit(f'two candidates for {table}: {tables[table][0]:#x} and {addr:#x}')
                tables[table] = (addr, run)
    missing = [t for t, _k, _o, _a in TABLE_KEYS if t not in tables]
    if missing:
        found = ', '.join(f'{a:#x} ({len(r)}: {r[0][0]} ...)' for a, r in runs)
        raise SystemExit(f'{missing} not found; runs: {found}')
    return tables


def find_huffman_table(img):
    found = []
    for vaddr, start, size in img.data_ranges():
        end = start + size - 1024
        for off in range(start, end + 1, 4):
            first = struct.unpack_from('<i', img.data, off)[0]
            if first <= 100000 or first >= 1 << 20:
                continue
            vals = struct.unpack_from('<256i', img.data, off)
            if all(0 <= v < first for v in vals[1:]) and sum(1 for v in vals if v > 0) > 200 and sum(vals) < 16 * first:
                found.append((vaddr + off - start, list(vals)))
    if len(found) != 1:
        raise SystemExit(f'msg_hData: {len(found)} candidates ' + ', '.join(f'{a:#x}' for a, _ in found))
    return found[0]


def find_event_names(img):
    found = []
    for vaddr, start, size in img.data_ranges():
        off = start
        while off <= start + size - 4:
            names = []
            o = off
            while o <= start + size - 4:
                name = img.cstring(struct.unpack_from('<I', img.data, o)[0])
                if not name or not re.match(r'^EV_[A-Z0-9_]+$', name):
                    break
                names.append(name)
                o += 4
            if names and names[0] == 'EV_NONE' and len(names) > 8:
                found.append((vaddr + off - start, names))
                off = o
            else:
                off += 4
    if len(found) != 1:
        raise SystemExit(f'eventnames: {len(found)} candidates')
    return found[0]


def extract(path):
    img = Image(path)
    tables = classify(find_netfield_tables(img))
    hdata = find_huffman_table(img)
    events = find_event_names(img)
    return img, tables, hdata, events


def ts_table(name, addr, run, comment):
    lines = [f'/** {comment} ({len(run)} fields). */',
             f'export const {name}: readonly NetFieldDef[] = [']
    for fname, ofs, bits in run:
        lines.append(f"    ['{fname}', {ofs}, {bits}],")
    lines.append('];')
    return '\n'.join(lines)


COMMENTS = {
    'entityStateFields': '`entityStateFields`: entityState_t, sent by `MSG_WriteDeltaEntity`',
    'archivedEntityFields': '`archivedEntityFields`: archivedEntity_t (server side, killcam archive; never sent to clients)',
    'clientStateFields': '`clientStateFields`: clientState_t, sent by `MSG_WriteDeltaClient`',
    'playerStateFields': '`playerStateFields`: playerState_t, sent by `MSG_WriteDeltaPlayerstate`',
    'objectiveFields': '`objectiveFields`: objective_t of playerState_t.objective[]',
    'hudElemFields': '`hudElemFields`: hudelem_t of playerState_t.hud.current[] / archival[]',
}


def main(argv):
    out = None
    paths = []
    i = 0
    while i < len(argv):
        if argv[i] == '-o':
            out = argv[i + 1]
            i += 2
        else:
            paths.append(argv[i])
            i += 1
    if not paths:
        raise SystemExit(__doc__)

    img, tables, (haddr, hdata), (eaddr, events) = extract(paths[0])
    print(f'{img.path.name} ({img.kind}, image base {img.image_base:#x}):')
    for t, _k, _o, _a in TABLE_KEYS:
        addr, run = tables[t]
        print(f'  {t:22s} {addr:#010x} {len(run):3d} fields')
    print(f'  {"msg_hData":22s} {haddr:#010x} 256 ints, sum {sum(hdata)}')
    print(f'  {"eventnames":22s} {eaddr:#010x} {len(events):3d} names')

    for other in paths[1:]:
        img2, tables2, (haddr2, hdata2), (eaddr2, events2) = extract(other)
        print(f'{img2.path.name} ({img2.kind}, image base {img2.image_base:#x}):')
        for t, _k, _o, _a in TABLE_KEYS:
            addr2, run2 = tables2[t]
            same = run2 == tables[t][1]
            print(f'  {t:22s} {addr2:#010x} {len(run2):3d} fields  {"identical" if same else "DIFFERENT"}')
            if not same:
                raise SystemExit(f'{t} differs between {paths[0]} and {other}')
        print(f'  {"msg_hData":22s} {haddr2:#010x}  {"identical" if hdata2 == hdata else "DIFFERENT"}')
        if hdata2 != hdata:
            raise SystemExit('msg_hData differs')
        print(f'  {"eventnames":22s} {eaddr2:#010x} {len(events2):3d} names  {"identical" if events2 == events else "DIFFERENT"}')
        if events2 != events:
            raise SystemExit('eventnames differ')

    if not out:
        return
    src = [Path(p).name for p in paths]
    parts = [
        '// GENERATED FILE - do not edit by hand.',
        f'// Generated by tools/extract-netfields.py from {src[0]} ({img.kind})'
        + (f', verified identical in {", ".join(src[1:])}.' if len(src) > 1 else '.'),
        '// The script scans the binary\'s data sections for the netField_t arrays { const char *name; int offset; int bits; }',
        '// for the 256 byte frequencies of the message Huffman tree and for the entity event name table. Regenerate with:',
        '//   python tools/extract-netfields.py "<CoD2MP_s.exe>" "<cod2_lnxded>" -o packages/net/src/netfields-data.ts',
        '//',
        '// bits: > 0 unsigned integer of that many bits, < 0 signed integer of -bits bits, 0 float (sent as a',
        '// biased 13-bit integer when it is whole, else raw), -99 hud element coordinate (biased 10-bit integer or raw',
        '// float), -100 angle (16-bit short). offset: byte offset into the game\'s struct (every field is 4 bytes).',
        '',
        '/** One `netField_t`: [name, byte offset, bits]. */',
        'export type NetFieldDef = readonly [name: string, offset: number, bits: number];',
        '',
    ]
    for t, _k, _o, _a in TABLE_KEYS:
        addr, run = tables[t]
        parts.append(ts_table(t, addr, run, COMMENTS[t]))
        parts.append('')
    parts.append(f'/** `msg_hData`: how often each byte value occurs, the Huffman tree is built from it. */')
    parts.append('export const msgHuffmanFrequencies: readonly number[] = [')
    for r in range(0, 256, 16):
        parts.append('    ' + ', '.join(str(v) for v in hdata[r:r + 16]) + ',')
    parts.append('];')
    parts.append('')
    parts.append(f'/** `eventnames`: the entity event names in event number order ({len(events)} events). */')
    parts.append('export const entityEventNames: readonly string[] = [')
    for name in events:
        parts.append(f"    '{name}',")
    parts.append('];')
    parts.append('')
    Path(out).write_text('\n'.join(parts), encoding='utf-8', newline='\n')
    print(f'wrote {out}')


if __name__ == '__main__':
    main(sys.argv[1:])
