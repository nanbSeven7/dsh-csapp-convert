/**
 * csapp-convert — x86-64 AT&T assembly → C translator (Host side, pure).
 *
 * 设计说明（写给复习的同学）：
 *   这里的“逆向”不是反编译器的还原，而是「每条指令 → 等价的 C 语句」的逐条转写：
 *     · 每个寄存器族（%rax/%eax/%ax/%al）对应一个 C 变量；
 *     · 每条指令翻译成一条（或几条）等价的 C 语句，可以与汇编逐条对照；
 *     · 条件码寄存器用“上一条影响标志位的指令”来建模，jcc / setcc / cmovcc
 *       直接翻译成对应的关系表达式（第 3 章 3.3.4 节的核心内容）；
 *     · 控制流保留为标号 + goto，与汇编里的 .L 标号一一对应，所以得到的 C
 *       和汇编有完全相同的分支与循环结构。
 *   这样得到的 C 在语义上与汇编等价，配合「逐条对照」一起看，可以清楚知道每
 *   条汇编到底做了什么。
 *
 * 支持的指令子集（即 gcc -Og 对整数程序常生成的指令）：
 *   mov/movz/movs、lea、add/sub/imul/idiv/div、and/or/xor/not/neg、shl/shr/sar、
 *   inc/dec、cmp/test + jcc/setcc/cmovcc、jmp、call、ret、cltd/cqto。
 * 超出范围的情况（栈帧、%rip 寻址、跳转表、间接调用等）会给出明确原因，不猜。
 */
import { parseOperand, REG_PARENT, REG_BITS } from './explain.js'

const PARAM_REGS = ['rdi', 'rsi', 'rdx', 'rcx', 'r8', 'r9']
const ARG_NAMES = ['a', 'b', 'c', 'd', 'e', 'f']
const BITS = { b: 8, w: 16, l: 32, q: 64 }

function ctype(bits, signed = true) {
  switch (bits) {
    case 8: return signed ? 'signed char' : 'unsigned char'
    case 16: return signed ? 'short' : 'unsigned short'
    case 64: return signed ? 'long' : 'unsigned long'
    default: return signed ? 'int' : 'unsigned int'
  }
}

function elemType(bits) {
  if (bits === 8) return 'char'
  if (bits === 16) return 'short'
  if (bits === 32) return 'int'
  return 'long'
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function stripComment(line) {
  let inStr = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"' && line[i - 1] !== '\\') inStr = !inStr
    if (!inStr && c === '#') return line.slice(0, i)
    if (!inStr && c === '/' && line[i + 1] === '/') return line.slice(0, i)
  }
  return line
}

function splitOperands(str) {
  const out = []
  let depth = 0
  let cur = ''
  let inStr = false
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (ch === '"' && str[i - 1] !== '\\') inStr = !inStr
    if (!inStr) {
      if (ch === '(') depth++
      if (ch === ')') depth--
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue }
    }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

function decodeAsmString(raw) {
  const m = raw.trim().match(/^"(.*)"$/s)
  if (!m) return null
  const s = m[1]
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') { out += s[i]; continue }
    const c = s[++i]
    if (c === 'n') out += '\n'
    else if (c === 't') out += '\t'
    else if (c === 'r') out += '\r'
    else if (c === '\\') out += '\\'
    else if (c === '"') out += '"'
    else if (/[0-7]/.test(c)) {
      let oct = c
      for (let k = 0; k < 2 && /[0-7]/.test(s[i + 1] || ''); k++) oct += s[++i]
      out += String.fromCharCode(parseInt(oct, 8))
    } else out += c
  }
  return out
}

function cStringLiteral(value) {
  let out = '"'
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (ch === '\n') out += '\\n'
    else if (ch === '\t') out += '\\t'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '"') out += '\\"'
    else if (code < 32 || code > 126) out += '\\' + code.toString(8).padStart(3, '0')
    else out += ch
  }
  return out + '"'
}

/**
 * Parse an AT&T listing into functions and data labels.
 * @returns {{functions: Array, data: Map}}
 */
export function parseAsmListing(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const data = new Map()
  const functions = []
  const globals = new Set()
  const jumpTargets = new Set()
  const callTargets = new Set()
  for (const l of lines) {
    const code = stripComment(l).trim()
    const g = code.match(/^\.glob(?:a)?l\s+([A-Za-z_.$][\w.$]*)/)
    if (g) { globals.add(g[1]); continue }
    const jm = code.match(/^j[a-z]+\s+([A-Za-z_.$][\w.$]*)/)
    if (jm) jumpTargets.add(jm[1])
    const cm = code.match(/^call[q]?\s+([A-Za-z_.$][\w.$]*)/)
    if (cm) callTargets.add(cm[1])
  }
  /** 试卷里的小标号（L1、.L3…）以及被 jcc/jmp 引用的名字，都是跳转目标而不是函数名。 */
  const isLocalLabel = (name) => name.startsWith('.L') || (jumpTargets.has(name) && !globals.has(name) && !callTargets.has(name))
  let section = '.text'
  let current = null
  let pendingData = null
  let pendingLabels = []

  const dataKind = { string: 'string', asciz: 'string', ascii: 'string', long: 'int', quad: 'long', zero: 'zero', space: 'zero' }

  for (const rawLine of lines) {
    const code = stripComment(rawLine).trim()
    if (!code) continue

    // Labels come first: `.L9:` starts with a dot.
    const lm = code.match(/^([A-Za-z_.$][\w.$]*):\s*(.*)$/)
    if (lm) {
      const name = lm[1]
      const rest = lm[2].trim()
      if (section === '.text') {
        if (isLocalLabel(name)) {
          if (current) { current.labels.add(name); pendingLabels.push(name) }
          else { current = { name: 'f', labels: new Set(), insns: [] }; current.labels.add(name); functions.push(current); pendingLabels.push(name) }
        } else {
          current = { name, labels: new Set(), insns: [] }
          functions.push(current)
          pendingLabels = []
        }
      } else if (!name.startsWith('.L')) {
        pendingData = name
        if (!data.has(name)) data.set(name, { name, kind: 'zero', value: 0 })
      }
      if (!rest) continue
      if (current && section === '.text') {
        const labels = pendingLabels
        pendingLabels = []
        pushInsn(current, rest, labels)
      }
      continue
    }

    if (code.startsWith('.')) {
      const dm = code.match(/^\.([A-Za-z_][\w.]*)\s*(.*)$/)
      if (!dm) continue
      const dir = dm[1].toLowerCase()
      const rest = dm[2] || ''
      if (dir === 'text') { section = '.text'; continue }
      if (dir === 'data') { section = '.data'; continue }
      if (dir === 'bss') { section = '.bss'; continue }
      if (dir === 'rodata') { section = '.rodata'; continue }
      if (dir === 'section') {
        const sec = (rest.match(/^([.\w]+)/) || [])[1] || '.text'
        section = /text/.test(sec) ? '.text' : /rodata/.test(sec) ? '.rodata' : /bss/.test(sec) ? '.bss' : /data/.test(sec) ? '.data' : 'other'
        continue
      }
      if (dataKind[dir]) {
        if (pendingData) {
          const entry = data.get(pendingData) || { name: pendingData }
          if (dataKind[dir] === 'string') { entry.kind = 'string'; entry.value = decodeAsmString(rest) ?? '' }
          else if (dataKind[dir] === 'zero') { entry.kind = 'zero'; entry.value = 0 }
          else { entry.kind = dataKind[dir]; entry.value = rest.replace(/^[^\-\d]*/, '').trim() || '0' }
          data.set(pendingData, entry)
          pendingData = null
        }
        continue
      }
      continue // .globl .type .size .p2align .file .loc .cfi_* .ident …
    }

    if (section !== '.text') continue
    if (!current) { current = { name: 'f', labels: new Set(), insns: [] }; functions.push(current) }
    const labels = pendingLabels
    pendingLabels = []
    pushInsn(current, code, labels)
  }

  return { functions: functions.filter((f) => f.insns.length > 0), data }
}

function pushInsn(fn, text, labels = []) {
  const im = text.match(/^([A-Za-z][\w.]*)\s*(.*)$/)
  if (!im) return
  const mnemonic = im[1].toLowerCase()
  const rest = im[2]
  if (/^".*"$/.test(rest.trim())) return // inline string data
  const ops = splitOperands(rest).map((o) => parseOperand(o))
  fn.insns.push({ mnemonic, ops, raw: text.trim().replace(/\s+/g, ' '), labels })
}

function info(reg) {
  const r = String(reg || '').toLowerCase()
  return { reg: r, parent: REG_PARENT[r] || null, bits: REG_BITS[r] || 0 }
}

// ---------------------------------------------------------------------------
// Instruction classification helpers
// ---------------------------------------------------------------------------

/** Does this instruction write its last (destination) operand? */
function writesDest(mn, argc) {
  if (/^cmp|^test/.test(mn)) return false
  if (/^j/.test(mn) || mn === 'ret' || mn === 'retq' || mn === 'nop' || mn === 'endbr64' || mn === 'hlt') return false
  if (/^(idiv|div|mul|cltd|cqto|cdq|cltq|cdqe|push|pop|leave|call)/.test(mn)) return false
  if (/^set/.test(mn)) return true
  if (/^cmov/.test(mn)) return true
  if (/^imul/.test(mn) && argc === 1) return false
  return true
}

/** Instructions that read their destination operand before writing it. */
function readsDest(mn) {
  return /^(add|sub|and|or|xor|adc|sbb|imul|inc|dec|neg|not|sal|shl|sar|shr|rol|ror)[bwlq]?$/.test(mn) || /^cmov/.test(mn)
}

const COND_CC = new Set(['e', 'z', 'ne', 'nz', 'l', 'le', 'g', 'ge', 'b', 'be', 'a', 'ae', 'c', 'nc', 's', 'ns', 'o', 'no', 'nae', 'na', 'nbe', 'nb', 'p', 'np'])

function jccCondition(mn) {
  if (!mn.startsWith('j') || mn === 'jmp' || mn === 'jmpq') return null
  const cc = mn.slice(1)
  return COND_CC.has(cc) ? cc : null
}

/**
 * Operand width of an instruction. Needed because condition-code suffixes
 * end in b/w/l/q themselves: `cmovnb` is a 32-bit cmov with condition "nb",
 * not a byte operation; `cmovgel` is a 32-bit cmov with an explicit l suffix.
 */
function bitsOf(mn) {
  if (/^cmov/.test(mn)) {
    const rest = mn.slice(4)
    if (COND_CC.has(rest)) return 32
    if (rest.length > 1 && 'bwlq'.includes(rest[rest.length - 1]) && COND_CC.has(rest.slice(0, -1))) return BITS[rest[rest.length - 1]]
    return 32
  }
  if (/^set/.test(mn)) return 8
  if (/^(j|call|ret|push|pop|cltd|cqto|cdq|cltq|cdqe|nop|endbr|hlt)/.test(mn)) return null
  const m = mn.match(/([bwlq])$/)
  if (!m) return 32
  if (/^(sal|shl|sar|shr|rol|ror)$/.test(mn)) return 32 // no suffix form
  return BITS[m[1]] || 32
}

/** Parse cmov mnemonic into { cc, bits }. */
function cmovInfo(mn) {
  const rest = mn.slice(4)
  if (COND_CC.has(rest)) return { cc: rest, bits: 32 }
  if (rest.length > 1 && 'bwlq'.includes(rest[rest.length - 1]) && COND_CC.has(rest.slice(0, -1))) return { cc: rest.slice(0, -1), bits: BITS[rest[rest.length - 1]] }
  return { cc: rest, bits: 32 }
}

/**
 * Per-instruction register reads/writes in the 64-bit register family space,
 * plus operand widths. Used for the parameter analysis.
 */
function effects(insn) {
  const mn = insn.mnemonic
  const ops = insn.ops
  const reads = new Set()
  const writes = new Set()
  const readBits = new Map() // parent -> max width read as value
  const addRead = (reg, bits) => {
    const i = info(reg); if (!i.parent) return
    reads.add(i.parent)
    readBits.set(i.parent, Math.max(readBits.get(i.parent) || 0, bits || i.bits))
  }
  const addWrite = (reg) => { const i = info(reg); if (i.parent) writes.add(i.parent) }

  const bits = bitsOf(mn) || 32
  const conv = mn.match(/^mov([zs])([bwlq])([bwlq])$/)

  if (mn === 'ret' || mn === 'retq') return { reads, writes, readBits } // %rax here is the returned value, not a parameter
  if (/^j/.test(mn)) {
    if (mn !== 'jmp' && mn !== 'jmpq') { /* flags only */ }
    else if (ops[0] && ops[0].indirect) { for (const r of ['rax', 'rcx', 'rdx', 'rsi', 'rdi']) reads.add(r) }
    return { reads, writes, readBits, term: 'jmp' }
  }
  if (mn === 'call' || mn === 'callq') {
    for (const r of ['rax', 'rcx', 'rdx', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11']) writes.add(r)
    return { reads, writes, readBits, term: 'call' }
  }
  if (mn === 'cltd' || mn === 'cdq' || mn === 'cqto') {
    reads.add('rax'); writes.add('rdx'); writes.add('rax'); return { reads, writes, readBits }
  }
  if (mn === 'cltq' || mn === 'cdqe') { reads.add('rax'); writes.add('rax'); return { reads, writes, readBits } }
  if (/^push/.test(mn)) {
    const r = ops[0] && ops[0].kind === 'reg' ? ops[0].reg : ''
    // saving a callee-saved register is bookkeeping for the C model, not a value read
    if (['rbx', 'rbp', 'r12', 'r13', 'r14', 'r15'].includes(r)) return { reads, writes, readBits }
    if (r) addRead(r)
    return { reads, writes, readBits }
  }
  if (/^pop/.test(mn)) {
    const r = ops[0] && ops[0].kind === 'reg' ? ops[0].reg : ''
    if (['rbx', 'rbp', 'r12', 'r13', 'r14', 'r15'].includes(r)) { writes.add(r); return { reads, writes, readBits } }
    if (r) addWrite(r)
    return { reads, writes, readBits }
  }
  if (mn === 'nop' || mn === 'endbr64' || mn === 'hlt') return { reads, writes, readBits }
  if (/^(idiv|div)/.test(mn)) {
    reads.add('rax'); reads.add('rdx'); writes.add('rax'); writes.add('rdx')
    addOperandReads(ops[0], (r, b) => addRead(r, conv ? 0 : b))
    return { reads, writes, readBits }
  }
  if (/^imul/.test(mn) && ops.length === 1) {
    reads.add('rax'); writes.add('rax'); writes.add('rdx'); addOperandReads(ops[0], addRead)
    return { reads, writes, readBits }
  }

  for (let oi = 0; oi < ops.length; oi++) {
    const op = ops[oi]
    if (!op) continue
    const isDst = oi === ops.length - 1 && writesDest(mn, ops.length)
    if (op.kind === 'reg' && op.reg) {
      if (isDst) { addWrite(op.reg); if (readsDest(mn)) addRead(op.reg, bits) }
      else addRead(op.reg, conv && oi === 0 ? BITS[conv[2]] : (/^cmov/.test(mn) ? cmovInfo(mn).bits : bits))
    } else if (op.kind === 'mem') {
      for (const b of [op.base, op.index]) {
        if (!b || b === 'rip' || b === 'eiz' || b === 'riz') continue
        const lea = mn.startsWith('lea')
        addRead(b, lea ? bits : (info(b).bits))
      }
    }
  }
  if (ops.length && /^set|^cmov/.test(mn) && ops[ops.length - 1].kind === 'reg') addWrite(ops[ops.length - 1].reg)
  return { reads, writes, readBits }
}

function addOperandReads(op, fn) {
  if (!op) return
  if (op.kind === 'reg' && op.reg) fn(op.reg, 0)
  else if (op.kind === 'mem') { if (op.base) fn(op.base, 0); if (op.index) fn(op.index, 0) }
}

// ---------------------------------------------------------------------------
// Function analysis: CFG dataflow for parameters, widths and pointer-ness
// ---------------------------------------------------------------------------

function analyzeFunction(fn) {
  const insns = fn.insns
  const labelIndex = new Map()
  insns.forEach((insn, i) => { for (const l of insn.labels || []) labelIndex.set(l, i) })
  const eff = insns.map(effects)
  const all = new Set()
  for (const e of eff) { for (const r of e.reads) all.add(r); for (const r of e.writes) all.add(r) }
  all.delete('rip')

  // --- must-defined dataflow (intersection): "which registers are definitely
  //     written before this instruction on every path from the entry?" ---
  const n = insns.length
  const inSets = Array.from({ length: n }, () => new Set(all))
  const outSets = Array.from({ length: n }, () => new Set(all))
  const succ = (i) => {
    const mn = insns[i].mnemonic
    const out = []
    if (mn === 'ret' || mn === 'retq') return out
    const target = insns[i].ops.find((o) => o.kind === 'label' || (o.kind === 'other' && o.text && /^\.?[A-Za-z_]/.test(o.text)))
    if (mn === 'jmp' || mn === 'jmpq') {
      const t = target && (target.symbol || target.text)
      if (t && labelIndex.has(t)) out.push(labelIndex.get(t))
      // a tail jump to another function ends the path; ignore for dataflow
      return out
    }
    if (jccCondition(mn)) {
      const t = target && (target.symbol || target.text)
      if (t && labelIndex.has(t)) out.push(labelIndex.get(t))
    }
    if (i + 1 < n) out.push(i + 1)
    return out
  }
  const preds = Array.from({ length: n }, () => [])
  for (let i = 0; i < n; i++) for (const s of succ(i)) preds[s].push(i)

  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < n; i++) {
      let newIn
      if (i === 0) newIn = new Set()
      else {
        newIn = null
        for (const p of preds[i]) {
          if (newIn === null) newIn = new Set(outSets[p])
          else for (const x of [...newIn]) if (!outSets[p].has(x)) newIn.delete(x)
        }
        if (newIn === null) newIn = new Set() // unreachable code: treat as fresh start
      }
      const newOut = new Set(newIn)
      for (const w of eff[i].writes) newOut.add(w)
      if (newIn.size !== inSets[i].size || newOut.size !== outSets[i].size) { inSets[i] = newIn; outSets[i] = newOut; changed = true }
    }
  }

  // --- read-before-write registers = incoming parameter candidates ---
  const rbw = new Map() // parent -> first read width
  for (let i = 0; i < n; i++) {
    for (const r of eff[i].reads) {
      if (inSets[i].has(r)) continue
      const w = eff[i].readBits.get(r) || 0
      rbw.set(r, Math.max(rbw.get(r) || 0, w))
    }
  }

  // --- widths, pointer-ness ---
  const regs = new Map()
  const get = (p) => {
    if (!regs.has(p)) regs.set(p, { parent: p, maxBits: 0, ptrBase: false, ptrElem: new Set(), leaIntoPtr: false, indexOnly: false })
    return regs.get(p)
  }
  let stack = false
  let frameUsable = false // %rbp/%rsp 只当栈帧基址 → 脚手架，可跳过
  let unsupported = null
  const narrowWritten = new Set() // registers that received a sub-64-bit value write
  const copyEdges = [] // [src, dst] register copies, for pointer-propagation
  const slots = new Map() // 栈槽：`-4(%rbp)` → { disp, bits }

  for (const insn of insns) {
    const mn = insn.mnemonic
    const ops = insn.ops
    const bits = bitsOf(mn)
    const conv = mn.match(/^mov([zs])([bwlq])([bwlq])$/)

    if (/^(push|pop)/.test(mn)) {
      const op = ops[0]
      if (op && op.kind === 'reg' && ['rbx', 'rbp', 'r12', 'r13', 'r14', 'r15'].includes(op.reg)) {
        if (op.reg === 'rbp') frameUsable = true
        continue // callee-saved bookkeeping disappears in the C model
      }
      unsupported = unsupported || `指令 ${insn.raw} 涉及在栈上传参或栈操作，超出自动还原范围`
      continue
    }
    // 栈帧脚手架：movq %rsp,%rbp / movq %rbp,%rsp / leave / subq $N,%rsp / addq $N,%rsp
    if (/^mov[qlwb]?$/.test(mn) && ops.length === 2 && ops[0].reg === 'rsp' && ops[1].reg === 'rbp') { frameUsable = true; continue }
    if (/^mov[qlwb]?$/.test(mn) && ops.length === 2 && ops[0].reg === 'rbp' && ops[1].reg === 'rsp') { frameUsable = true; continue }
    if (mn === 'leave') { frameUsable = true; continue }
    if ((mn === 'subq' || mn === 'addq') && ops[1] && ops[1].reg === 'rsp' && ops[0] && ops[0].kind === 'imm') { frameUsable = true; continue }
    if (/^(sub|add|and|or)/.test(mn) && ops.some((o) => o.reg === 'rsp')) { frameUsable = true; continue }

    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi]
      if (!op) continue
      if (op.kind === 'reg' && op.reg) {
        const i = info(op.reg)
        if (!i.parent || i.parent === 'rip') continue
        const r = get(i.parent)
        let effBits = conv ? (oi === 0 ? BITS[conv[2]] : BITS[conv[3]]) : (bits || i.bits)
        if (/^(cltd|cdq|cqto|cltq|cdqe)/.test(mn)) effBits = i.bits
        if (/^set/.test(mn)) effBits = 8
        if (/^cmov/.test(mn)) effBits = cmovInfo(mn).bits
        r.maxBits = Math.max(r.maxBits, effBits)
        if (conv && oi === 1 && BITS[conv[3]] < 64) narrowWritten.add(i.parent)
        else if (oi === ops.length - 1 && writesDest(mn, ops.length) && effBits < 64) narrowWritten.add(i.parent)
        if (oi === ops.length - 1 && writesDest(mn, ops.length) && /^mov[bwlq]$/.test(mn) === false) r.maxBits = Math.max(r.maxBits, effBits)
        if (i.parent === 'rbp' || i.parent === 'rsp') { stack = true; if (i.parent === 'rbp' && /^mov/.test(mn) && oi === 0 && ops[1] && ops[1].reg !== 'rsp') { /* lea/值用法 */ } }
      } else if (op.kind === 'mem') {
        if (op.base === 'rip' || op.symbol) {
          if (op.base === 'rip') { /* rip-relative data: global */ }
        }
        for (const b of [op.base, op.index]) {
          if (!b || b === 'rip' || b === 'eiz' || b === 'riz') continue
          const i = info(b)
          if (!i.parent) continue
          const r = get(i.parent)
          const lea = mn.startsWith('lea')
          const lea32 = lea && bits === 32
          r.maxBits = Math.max(r.maxBits, lea ? (lea32 ? Math.min(i.bits, 32) : i.bits) : i.bits)
          if (op.base === b && !lea) {
            r.ptrBase = true
            const convRead = conv ? BITS[conv[2]] : null
            r.ptrElem.add(convRead || bits || 32)
          }
          if (op.index === b) r.indexOnly = true
          if (i.parent === 'rbp' || i.parent === 'rsp') {
            if (lea) { stack = true; continue }
            const disp = op.disp || 0
            if (op.index || op.symbol) { stack = true; continue }
            // 局部变量槽（-4(%rbp) / -4(%rsp)）：记下来，翻译成 C 局部变量
            const key = `${disp}`
            if (!slots.has(key)) slots.set(key, { disp, bits: bits || 32 })
            frameUsable = true
          }
        }
      }
    }
    // Implicit operands of cltd/cqto/idiv/div participate in the register model.
    if (/^(cltd|cdq|cqto)/.test(mn)) { get('rdx').maxBits = Math.max(get('rdx').maxBits, mn === 'cqto' ? 64 : 32); get('rax').maxBits = Math.max(get('rax').maxBits, 32) }
    if (/^(idiv|div)/.test(mn)) { get('rax').maxBits = Math.max(get('rax').maxBits, bits || 32); get('rdx').maxBits = Math.max(get('rdx').maxBits, mn.endsWith('q') ? 64 : 32) }
    if (/^imul/.test(mn) && ops.length === 1) { get('rax').maxBits = Math.max(get('rax').maxBits, bits || 32); get('rdx').maxBits = Math.max(get('rdx').maxBits, bits || 32) }
    if (mn === 'leaq' || mn === 'lea') {
      const s = ops[0]; const d = ops[1]
      if (s && s.kind === 'mem' && s.symbol && d && d.kind === 'reg' && d.reg && REG_BITS[d.reg] === 64) {
        const r = get(info(d.reg).parent); r.leaIntoPtr = true
      }
    }
    // Register-to-register copy of a 64-bit value: remember the edge so a
    // pointer that is first copied into another register can be traced back.
    if (/^movq$/.test(mn) && ops[0] && ops[0].kind === 'reg' && ops[1] && ops[1].kind === 'reg' && ops[1].reg && REG_BITS[ops[1].reg] === 64) {
      const sp = info(ops[0].reg).parent, dp = info(ops[1].reg).parent
      if (sp && dp && sp !== dp) copyEdges.push([sp, dp])
    }
    // lea with a register base or index that is a pointer: result is a pointer
    if (/^lea/.test(mn) && ops[1] && ops[1].kind === 'reg' && ops[1].reg && REG_BITS[ops[1].reg] === 64) {
      const s = ops[0]
      const bases = s && s.kind === 'mem' ? [s.base, s.index].filter(Boolean) : []
      for (const b of bases) {
        const sr = info(b).parent
        if (sr) copyEdges.push([sr, info(ops[1].reg).parent])
      }
    }
  }
  // Pointer-ness flows along the copy edges: if a copied register is used as
  // a memory base, the register it came from is a pointer too.
  for (let pass = 0; pass < 8; pass++) {
    let grew = false
    for (const [src, dst] of copyEdges) {
      const d = regs.get(dst), s = regs.get(src)
      if (!d || !s) continue
      if (d.ptrBase || d.leaIntoPtr || d.ptrCopy) {
        if (!(s.ptrCopy || s.ptrBase || s.leaIntoPtr)) { s.ptrCopy = true; grew = true }
      }
    }
    if (!grew) break
  }
  // The pointer element width of a copied pointer follows its pointer source.
  for (let pass = 0; pass < 8; pass++) {
    let grew = false
    for (const [src, dst] of copyEdges) {
      const d = regs.get(dst), s = regs.get(src)
      if (!d || !s) continue
      if (d.ptrElem.size === 0 && s.ptrElem.size) { for (const b of s.ptrElem) d.ptrElem.add(b); grew = true }
      if (s.ptrElem.size === 0 && d.ptrElem.size) { for (const b of d.ptrElem) s.ptrElem.add(b); grew = true }
    }
    if (!grew) break
  }
  for (const [p, w] of rbw) { if (!regs.has(p)) get(p); regs.get(p).maxBits = Math.max(regs.get(p).maxBits, w) }
  for (const r of regs.values()) { if (r.indexOnly && !r.ptrBase) r.maxBits = Math.max(r.maxBits, 32) }
  return { regs, rbw, stack, frameUsable, slots, unsupported, all, narrowWritten }
}

// ---------------------------------------------------------------------------
// Translator
// ---------------------------------------------------------------------------

class Translator {
  constructor(fn, data) {
    this.fn = fn
    this.data = data
    this.stmts = []
    this.mapping = []
    this.notes = []
    this.error = null
    this.vars = {}
    this.flag = null
    this.touched = new Set()
    this.clobbered = new Set()
    this.extCalls = new Set()
    this.paramRegs = []
  }

  fail(msg) { if (!this.error) this.error = msg; return null }
  emit(s) { this.stmts.push(s) }

  var(reg) {
    const i = info(reg)
    if (!i.parent) return reg
    const v = this.vars[i.parent]
    return v ? v.name : reg
  }

  /** C expression reading a register at the given operand width. */
  read(reg, bits, signed = true) {
    const v = this.vars[info(reg).parent]
    if (!v) return reg
    if (v.type === 'ptr') {
      // A pointer register reused for a scalar value (e.g. movzbl (%rax),%eax
      // reloads %eax with a byte): read it back as the integer in the low bits.
      if (!bits || bits >= 64) return v.name
      return `(${ctype(bits, signed)})(long)${v.name}`
    }
    if (bits === 64 && v.type === 'int' && v.narrow) return `(long)${v.name}`
    if (!bits || bits >= 32) {
      if (!signed && bits === 32 && v.type === 'int') return `(unsigned int)${v.name}`
      if (!signed && bits === 64 && v.type === 'long') return `(unsigned long)${v.name}`
      return v.name
    }
    return `(${ctype(bits, signed)})${v.name}`
  }

  /** Address component from an index/base register: 32-bit values are widened to 64 bits. */
  indexValue(reg, scale) {
    const v = this.vars[info(reg).parent]
    let base
    if (!v) base = reg
    else if (v.type === 'ptr') base = `(long)${v.name}`
    else if (v.type === 'long') base = v.name
    else base = info(reg).bits > 32 ? v.name : `(long)${v.name}`
    if (scale && scale !== 1) return `${/^\w+$/.test(base) ? base : `(${base})`} * ${scale}`
    return base
  }

  /** Address expression for a memory operand. Pointer variables contribute `(char *)p`. */
  addr(op) {
    if (op.symbol && (!op.base || op.base === 'rip') && !op.index) {
      const d = this.data.get(op.symbol)
      if (d) return d.cName
      if (op.symbol.startsWith('.L')) return '0 /* 内部标号 */'
      return op.symbol
    }
    const parts = []
    if (op.base && op.base !== 'rip') {
      const v = this.vars[op.base]
      parts.push(v && v.type === 'ptr' ? `(char *)${v.name}` : this.indexValue(op.base, 1, op.disp === undefined))
    }
    if (op.index) {
      parts.push(this.indexValue(op.index, op.scale || 1))
    }
    let expr = parts.join(' + ')
    const disp = op.disp || 0
    if (disp !== 0) {
      if (!expr) expr = `${disp}`
      else if (disp < 0) expr = `${expr} - ${Math.abs(disp)}`
      else expr = `${expr} + ${disp}`
    }
    if (op.symbol && !this.data.has(op.symbol)) expr = expr ? `${op.symbol} + ${expr}` : op.symbol
    return expr || '0'
  }

  /** C lvalue / rvalue for a memory operand at a given width. */
  mem(op, bits, signed = true) {
    const t = ctype(bits, signed)
    // 栈帧中的局部变量（-4(%rbp) / -8(%rsp)）→ C 局部变量，用槽偏移命名（v4/v8）
    if (op.base && (op.base === 'rbp' || op.base === 'rsp') && !op.index && !op.symbol) {
      const key = String(op.disp || 0)
      const s = this.slotInfo && this.slotInfo.get(key)
      if (s) return s.name
      const fallback = (op.disp || 0) < 0 ? 'v' + Math.abs(op.disp || 0) : 'p' + (op.disp || 0)
      this.slotInfo = this.slotInfo || new Map()
      this.slotInfo.set(key, { name: fallback, bits: bits || 32 })
      return fallback
    }
    // Typed pointer with matching element width → print as array indexing.
    if (op.base && !op.symbol && this.vars[op.base] && this.vars[op.base].type === 'ptr') {
      const v = this.vars[op.base]
      const et = elemType(v.elem)
      const d = op.disp || 0
      if (bits === v.elem && !op.index && d === 0) return `*(${et} *)${v.name}`
      if (bits === v.elem && op.index && (op.scale || 1) === v.elem && d % v.elem === 0) {
        const idx = this.var(op.index)
        const off = d / v.elem
        return `((${et} *)${v.name})[${idx}${off ? (off > 0 ? ` + ${off}` : ` - ${-off}`) : ''}]`
      }
    }
    return `*(${t} *)(${this.addr(op)})`
  }

  src(op, bits, signed = true) {
    if (!op) return '0'
    if (op.kind === 'imm') return op.value !== undefined ? String(op.value) : op.text.replace(/^\$/, '')
    if (op.kind === 'reg') return this.read(op.reg, bits, signed)
    if (op.kind === 'mem') return this.mem(op, bits, signed)
    if (op.kind === 'label') {
      const d = this.data.get(op.symbol)
      return d ? d.cName : op.symbol
    }
    return op.text
  }

  dst(reg) { return this.var(reg) }

  /**
   * Assignment to a register variable. A register that is typed as a pointer
   * can still receive a scalar value in some listings (a pointer slot reloaded
   * with a byte); the cast keeps the generated C well typed.
   */
  assignTo(reg, bits, expr) {
    const v = this.vars[info(reg).parent]
    const name = this.var(reg)
    if (v && v.type === 'ptr' && bits && bits < 64) return `${name} = (${elemType(v.elem)} *)(long)(${expr});`
    return `${name} = ${expr};`
  }

  // ---- condition codes → C relational expressions ----
  condition(cc) {
    const f = this.flag
    if (!f) return null
    const U = (x) => `(unsigned)(${x})`
    if (f.kind === 'cmp') {
      const { a, b } = f
      switch (cc) {
        case 'e': case 'z': return `${a} == ${b}`
        case 'ne': case 'nz': return `${a} != ${b}`
        case 'l': return `${a} < ${b}`
        case 'le': return `${a} <= ${b}`
        case 'g': return `${a} > ${b}`
        case 'ge': return `${a} >= ${b}`
        case 'b': case 'c': case 'nae': return `${U(a)} < ${U(b)}`
        case 'be': case 'na': return `${U(a)} <= ${U(b)}`
        case 'a': case 'nbe': return `${U(a)} > ${U(b)}`
        case 'ae': case 'nb': case 'nc': return `${U(a)} >= ${U(b)}`
        default: return null
      }
    }
    if (f.kind === 'test') {
      const { a, b } = f
      const same = a === b
      switch (cc) {
        case 'e': case 'z': return same ? `${a} == 0` : `(${a} & ${b}) == 0`
        case 'ne': case 'nz': return same ? `${a} != 0` : `(${a} & ${b}) != 0`
        case 's': return same ? `${a} < 0` : `(${a} & ${b}) < 0`
        case 'ns': return same ? `${a} >= 0` : `(${a} & ${b}) >= 0`
        case 'g': return same ? `${a} > 0` : `(${a} & ${b}) > 0`
        case 'ge': return same ? `${a} >= 0` : `(${a} & ${b}) >= 0`
        case 'l': return same ? `${a} < 0` : `(${a} & ${b}) < 0`
        case 'le': return same ? `${a} <= 0` : `(${a} & ${b}) <= 0`
        case 'a': return same ? `${a} > 0` : `(${a} & ${b}) > 0`
        case 'b': case 'c': return `0 /* test 之后 CF=0，此条件恒不成立 */`
        case 'ae': case 'nb': case 'nc': return `1 /* test 之后 CF=0，此条件恒成立 */`
        case 'be': return same ? `${a} == 0` : `(${a} & ${b}) == 0`
        default: return null
      }
    }
    // arithmetic result
    const a = f.expr
    if (f.signedFlag === undefined) return null
    switch (cc) {
      case 'e': case 'z': return `${a} == 0`
      case 'ne': case 'nz': return `${a} != 0`
      case 's': case 'l': return `${a} < 0`
      case 'ns': case 'ge': return `${a} >= 0`
      case 'g': return `${a} > 0`
      case 'le': return `${a} <= 0`
      default: return null
    }
  }

  // ---- variables ----
  assign() {
    const { regs, rbw } = this.analysis
    for (const p of regs.keys()) {
      if (p === 'rsp' || p === 'rbp' || p === 'rip') {
        if ((p === 'rsp' || p === 'rbp') && this.analysis.frameUsable) continue
        this.fail(`函数使用了 %${p}（栈帧或栈寻址），暂不自动还原，请参考逐行讲解。`)
        return false
      }
    }
    for (const p of ['rbp', 'rsp']) regs.delete(p)
    // 栈帧里的局部变量：-4(%rbp) / -8(%rsp) → C 局部变量 v4 / v8（按栈偏移命名）
    for (const [key, info0] of this.analysis.slots.entries()) {
      const disp = info0.disp
      const name = (disp < 0 ? 'v' : 'p') + Math.abs(disp)
      this.vars['slot:' + key] = { name, type: (info0.bits || 32) > 32 ? 'long' : 'int', param: false, elem: 0, narrow: false, slot: true, disp }
      this.slotInfo = this.slotInfo || new Map()
      this.slotInfo.set(key, { name, bits: info0.bits || 32 })
    }
    const paramSet = new Set(PARAM_REGS.filter((p) => rbw.has(p)))
    for (const p of rbw.keys()) if (!PARAM_REGS.includes(p)) paramSet.add(p) // non-ABI incoming: unusual, still a parameter

    // 试卷约定：变量默认映射 a→%eax, b→%ebx, c→%ecx, d→%edx。
    // 命名顺序：先 System V 的参数寄存器（%rdi,%rsi,%rdx,%rcx,%r8,%r9 → a,b,c,d,e,f），
    // 其余寄存器按「a→%eax, b→%ebx, c→%ecx, d→%edx」的试卷默认映射，冲突才退回寄存器名。
    const CANON = ['rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15']
    const EXAM_NAME = { rax: 'a', rbx: 'b', rcx: 'c', rdx: 'd' }
    const taken = new Set()
    const names = new Map()
    const abiParams = PARAM_REGS.filter((p) => regs.has(p) && paramSet.has(p))
    abiParams.forEach((p, i) => { const n = ARG_NAMES[i] || ('arg' + (i + 1)); taken.add(n); names.set(p, n) })
    const rest = [...regs.keys()].filter((p) => !names.has(p)).sort((x, y) => CANON.indexOf(x) - CANON.indexOf(y))
    for (const p of rest) {
      let n = EXAM_NAME[p]
      if (!n || taken.has(n)) n = p.replace(/^(r\d+)$/, '$1d').replace(/^r(ax|bx|cx|dx|si|di|bp|sp)$/, (m, x) => 'e' + x)
      while (taken.has(n)) n += '_'
      taken.add(n)
      names.set(p, n)
    }

    for (const [p, r] of regs) {
      const isParam = paramSet.has(p)
      let type
      const narrow = this.analysis.narrowWritten.has(p)
      // A register family that receives a scalar value write (movzbl into %eax,
      // addl, setcc …) cannot be a pointer variable: gcc reuses %rax/%eax as a
      // scratch value register after the pointer is no longer needed.
      if ((r.leaIntoPtr || r.ptrBase || r.ptrCopy) && !narrow) type = 'ptr'
      else if (r.maxBits > 32) type = 'long'
      else type = 'int'
      const name = names.get(p) || p
      let elem = 0
      if (type === 'ptr') {
        // A pointer the function only uses for character access (movzbl/movb) is char *.
        // Prefer the widest element stored; a pure byte access still means char.
        if (r.ptrBase && r.ptrElem.size) elem = Math.max(...r.ptrElem)
        else if ([...r.ptrElem].length === 0 || [...r.ptrElem].every((b) => b === 8)) elem = 8
        else elem = Math.min(...r.ptrElem)
        if (!r.ptrBase && !r.leaIntoPtr) elem = 8
      }
      this.vars[p] = { name, type, param: isParam, elem, narrow: this.analysis.narrowWritten.has(p) }
      if (isParam) this.paramRegs.push({ p, name, type, elem })
    }
    return true
  }

  run() {
    const a = analyzeFunction(this.fn)
    this.analysis = a
    if (a.unsupported) return this.fail(a.unsupported)
    if (a.stack && !a.frameUsable) return this.fail('函数使用了栈帧（%rsp/%rbp 上的局部变量），暂不自动还原为 C；请在“逐行讲解”中查看每条指令的含义。')
    if (!this.assign()) return null
    for (const insn of this.fn.insns) {
      const start = this.stmts.length
      this.step(insn)
      if (this.error) return null
      const produced = this.stmts.slice(start).filter((s) => !/^\s*[A-Za-z_]\w*:\s*$/.test(s) && !s.trim().startsWith('/*'))
      // Every statement this instruction produced; label-only lines yield '' and are
      // left out of the instruction→C table (labels are not instructions).
      this.mapping.push({ asm: insn.raw, c: produced.map((s) => s.trim()).join(' ') })
      // track which ABI argument registers have been set since the last call
      this.trackTouched(insn)
    }
    return this.finish()
  }

  trackTouched(insn) {
    const mn = insn.mnemonic
    if (/^call/.test(mn)) { this.touched.clear(); return }
    if (/^(cmp|test|j|push|pop|ret|nop|endbr|cltd|cqto|cdq)/.test(mn)) return
    const ops = insn.ops
    const d = ops[ops.length - 1]
    if (d && d.kind === 'reg' && d.reg) {
      const p = info(d.reg).parent
      if (PARAM_REGS.includes(p) && writesDest(mn, ops.length)) this.touched.add(p)
    }
  }

  collectArgs() {
    const args = []
    for (const p of PARAM_REGS) {
      const v = this.vars[p]
      if (!v) break
      if (this.touched.has(p) || (v.param && !this.clobbered.has(p))) { args.push(v.name); continue }
      break
    }
    return args
  }

  finish() {
    const rax = this.vars.rax
    let retType = 'void'
    if (rax) retType = rax.type === 'ptr' ? `${elemType(rax.elem)} *` : rax.type
    const params = this.paramRegs.slice().sort((x, y) => paramOrder(x.p) - paramOrder(y.p)).map((p) => {
      if (p.type === 'ptr') return `${elemType(p.elem)} *${p.name}`
      return `${p.type} ${p.name}`
    }).join(', ') || 'void'

    // group local declarations by type
    const groups = new Map()
    for (const v of Object.values(this.vars)) {
      if (v.param) continue
      let t = v.type === 'ptr' ? `${elemType(v.elem)} *` : v.type
      if (!groups.has(t)) groups.set(t, [])
      const n = groups.get(t)
      if (!n.includes(v.name)) n.push(v.name)
    }
    const body = []
    if (groups.size) {
      const decls = [...groups].map(([t, names]) => t.endsWith('*') ? `${t}${names.join(', *')}` : `${t} ${names.join(', ')}`)
      body.push('    ' + decls.join('; ') + ';')
    }
    const structured = structure(this.stmts)
    let depth = 0
    for (const s of structured) {
      if (s === '}') {
        depth = Math.max(0, depth - 1)
        body.push('    ' + '    '.repeat(depth) + '}')
      } else if (s === '} else {') {
        depth = Math.max(0, depth - 1)
        body.push('    ' + '    '.repeat(depth) + '} else {')
        depth += 1
      } else if (/^\} while \(/.test(s)) {
        depth = Math.max(0, depth - 1)
        body.push('    ' + '    '.repeat(depth) + s)
      } else if (isLabelLine(s)) {
        body.push(s) // goto 标签顶格，和 C 里的标签写法一致
      } else {
        body.push('    ' + '    '.repeat(depth) + s)
        if (s.endsWith('{')) depth += 1
      }
    }
    return { signature: `${retType} ${this.fn.name}(${params})`, body, retType, mapping: this.mapping }
  }

  // ---- one instruction ----
  step(insn) {
    const mn = insn.mnemonic
    const ops = insn.ops
    const bits = bitsOf(mn) || 32

    for (const l of insn.labels || []) this.stmts.push(cLabel(l) + ':')

    if (mn === 'nop' || mn === 'endbr64' || mn === 'endbr32' || mn === 'hlt') return
    if (/^(push|pop)/.test(mn)) return // callee-saved registers are ordinary C locals here
    if ((mn === 'subq' || mn === 'addq') && ops[1] && ops[1].reg === 'rsp') return
    if (mn === 'leave') return
    if (/^mov[qlwb]?$/.test(mn) && ops.length === 2 && ((ops[0].reg === 'rsp' && ops[1].reg === 'rbp') || (ops[0].reg === 'rbp' && ops[1].reg === 'rsp'))) return
    if (/^(push|pop)/.test(mn)) return

    // 操作数个数不够（例如把 `movl %eax` 漏写了源操作数）→ 明确报错，而不是抛异常读到 undefined
    const twoOperandOnly = /^(mov[bwlq]|mov[zs][bwlq][bwlq]|lea[bwlq]?|add[bwlq]|sub[bwlq]|and[bwlq]|or[bwlq]|xor[bwlq]|adc[bwlq]|sbb[bwlq]|cmp[bwlq]|test[bwlq])$/.test(mn) ||
      (/^cmov/.test(mn) && ops.length >= 1 && ops.length < 2)
    if (twoOperandOnly && ops.length < 2) {
      return this.fail(`指令 ${insn.raw} 操作数不足：AT&T 是「源, 目的」两个操作数（课本写法）`)
    }

    if (mn === 'ret' || mn === 'retq') {
      const rax = this.vars.rax
      this.emit(rax ? `return ${rax.name};` : 'return;')
      return
    }
    if (mn === 'cltd' || mn === 'cdq') { this.emit(`${this.var('edx')} = (${this.var('eax')} < 0) ? -1 : 0;`); this.flag = null; return }
    if (mn === 'cqto') { this.emit(`${this.var('rdx')} = (${this.var('rax')} < 0) ? -1 : 0;`); this.flag = null; return }
    if (mn === 'cltq' || mn === 'cdqe') { this.emit(`${this.var('rax')} = ${this.var('eax')};`); this.flag = null; return }

    if (/^call/.test(mn)) { this.call(insn); return }

    if (mn === 'jmp' || mn === 'jmpq') {
      if (ops[0].indirect) return this.fail('不支持间接跳转（switch 跳转表或函数指针）：' + insn.raw)
      const target = ops[0].symbol || ops[0].text
      if (this.fn.labels.has(target)) { this.emit(`goto ${cLabel(target)};`); return }
      // tail call: jumping to another function leaves this one
      if (target && !target.startsWith('.L')) {
        const args = this.collectArgs()
        this.emit(`return ${target}(${args.join(', ')});`)
        this.extCalls.add(target)
        return
      }
      return this.fail('跳转目标不是本函数内的标号：' + insn.raw)
    }
    const cc = jccCondition(mn)
    if (cc) {
      const cond = this.condition(cc)
      if (!cond) return this.fail(`无法根据上一条指令确定 ${mn} 的条件：${insn.raw}`)
      const target = ops[0].symbol || ops[0].text
      this.emit(`if (${cond}) goto ${cLabel(target)};`)
      return
    }
    if (/^set/.test(mn)) {
      const cond = this.condition(mn.slice(3))
      if (!cond) return this.fail(`无法确定 ${mn} 的条件：${insn.raw}`)
      const d = ops[0]
      if (d.kind === 'reg') this.emit(this.assignTo(d.reg, 8, `(${cond}) ? 1 : 0`))
      else if (d.kind === 'mem') this.emit(`${this.mem(d, 8, false)} = (${cond}) ? 1 : 0;`)
      else return this.fail(`${mn} 目标形式不支持：${insn.raw}`)
      this.flag = null
      return
    }
    if (/^cmov/.test(mn)) {
      const cm = cmovInfo(mn)
      const cond = this.condition(cm.cc)
      if (!cond) return this.fail(`无法确定 ${mn} 的条件：${insn.raw}`)
      const [s, d] = ops
      if (d.kind !== 'reg') return this.fail('cmov 目标必须是寄存器：' + insn.raw)
      const dn = this.dst(d.reg)
      this.emit(`${dn} = (${cond}) ? ${this.src(s, cm.bits, true)} : ${dn};`)
      this.flag = null
      return
    }
    if (/^cmp[bwlq]$/.test(mn)) {
      const [s, d] = ops
      this.flag = { kind: 'cmp', a: this.src(d, bits, true), b: this.src(s, bits, true), bits }
      return
    }
    if (/^test[bwlq]$/.test(mn)) {
      const [s, d] = ops
      this.flag = { kind: 'test', a: this.src(d, bits, true), b: this.src(s, bits, true), bits }
      return
    }
    if (/^lea[bwlq]$/.test(mn) || mn === 'lea') {
      const [s, d] = ops
      if (s.kind !== 'mem') return this.fail('lea 的源必须是地址表达式：' + insn.raw)
      if (d.kind !== 'reg') return this.fail('lea 的目标必须是寄存器：' + insn.raw)
      const dv = this.vars[info(d.reg).parent]
      let expr = this.addr(s)
      if (dv && dv.type === 'ptr') expr = `(${elemType(dv.elem)} *)(${expr})`
      else if (bits === 32 && (!dv || dv.type !== 'int')) expr = `(int)(${expr})`
      this.emit(`${this.dst(d.reg)} = ${expr};`)
      return
    }
    if (/^mov[bwlq]$/.test(mn)) {
      const [s, d] = ops
      if (d.kind === 'reg') {
        let expr
        if (s.kind === 'imm') expr = s.value !== undefined ? String(s.value) : s.text
        else if (s.kind === 'reg') expr = this.read(s.reg, bits, true)
        else if (s.kind === 'mem') expr = this.mem(s, bits, true)
        else if (s.kind === 'label') expr = this.src(s, bits, true)
        else return this.fail('mov 源操作数不支持：' + insn.raw)
        if (s.kind === 'imm' && s.value === 0) expr = '0'
        const dv = this.vars[info(d.reg).parent]
        const sv = s.kind === 'reg' ? this.vars[info(s.reg).parent] : null
        if (dv && dv.type !== 'ptr' && sv && sv.type === 'ptr') expr = `(long)${expr}`
        this.emit(this.assignTo(d.reg, bits, expr))
      } else if (d.kind === 'mem') {
        this.emit(`${this.mem(d, bits, true)} = ${this.src(s, bits, true)};`)
      } else return this.fail('mov 目标操作数不支持：' + insn.raw)
      return
    }
    const mv = mn.match(/^mov([zs])([bwlq])([bwlq])$/)
    if (mv) {
      const signed = mv[1] === 's'
      const fromBits = BITS[mv[2]]
      const toBits = BITS[mv[3]]
      const [s, d] = ops
      if (d.kind !== 'reg') return this.fail(`${mn} 的目标必须是寄存器：${insn.raw}`)
      let expr
      if (s.kind === 'reg') expr = this.read(s.reg, fromBits, signed)
      else if (s.kind === 'mem') expr = this.mem(s, fromBits, signed)
      else if (s.kind === 'imm') expr = s.value !== undefined ? String(s.value) : s.text
      else return this.fail(`${mn} 的源不支持：${insn.raw}`)
      this.emit(this.assignTo(d.reg, toBits, toBits === 32 && fromBits === 8 && !signed ? expr : `(${ctype(toBits, signed)})(${expr})`))
      return
    }
    const ar = mn.match(/^(add|sub|and|or|xor|adc|sbb)([bwlq])$/)
    if (ar) {
      const opName = ar[1]
      const b = BITS[ar[2]]
      const [s, d] = ops
      if (opName === 'xor' && s.kind === 'reg' && d.kind === 'reg' && info(s.reg).parent === info(d.reg).parent) {
        this.emit(this.assignTo(d.reg, b, '0'))
        this.flag = { kind: 'expr', expr: this.dst(d.reg), bits: b }
        return
      }
      const opC = { add: '+', sub: '-', and: '&', or: '|', xor: '^', adc: '+', sbb: '-' }[opName]
      if (d.kind === 'reg') {
        const dn = this.dst(d.reg)
        const dv = this.vars[info(d.reg).parent]
        const rhs = this.src(s, b, true)
        if (dv && dv.type === 'ptr' && (opName === 'add' || opName === 'sub')) {
          // pointer arithmetic: do it in bytes so the element type cannot distort it
          this.emit(`${dn} = (${elemType(dv.elem)} *)((char *)${dn} ${opName === 'add' ? '+' : '-'} ${rhs});`)
          this.flag = null
          return
        }
        this.emit(`${dn} = ${dn} ${opC} ${rhs};`)
        this.flag = { kind: 'expr', expr: dn, bits: b, signedFlag: true }
      } else if (d.kind === 'mem') {
        const lv = this.mem(d, b, true)
        this.emit(`${lv} = ${lv} ${opC} ${this.src(s, b, true)};`)
        this.flag = { kind: 'expr', expr: lv, bits: b, signedFlag: true }
      } else return this.fail('算术指令的目标不支持：' + insn.raw)
      return
    }
    const id = mn.match(/^(inc|dec)([bwlq])?$/)
    if (id) {
      const op = id[1] === 'inc' ? '+=' : '-='
      const d = ops[0]
      if (d.kind === 'reg') { const dn = this.dst(d.reg); this.emit(`${dn} ${op} 1;`); this.flag = { kind: 'expr', expr: dn, bits, signedFlag: true } }
      else if (d.kind === 'mem') { const lv = this.mem(d, bits, true); this.emit(`${lv} ${op} 1;`); this.flag = { kind: 'expr', expr: lv, bits, signedFlag: true } }
      else return this.fail('inc/dec 目标不支持：' + insn.raw)
      return
    }
    const un = mn.match(/^(neg|not)([bwlq])?$/)
    if (un) {
      const kind = un[1]
      const d = ops[0]
      const dn = d.kind === 'reg' ? this.dst(d.reg) : d.kind === 'mem' ? this.mem(d, bits, true) : null
      if (!dn) return this.fail(`${kind} 目标不支持：${insn.raw}`)
      this.emit(`${dn} = ${kind === 'neg' ? '-' : '~'}${dn};`)
      if (kind === 'neg') this.flag = { kind: 'expr', expr: dn, bits, signedFlag: true }
      else this.flag = null
      return
    }
    if (/^imul/.test(mn)) {
      if (ops.length === 2) {
        const b = bits
        const [s, d] = ops
        if (d.kind === 'reg') { const dn = this.dst(d.reg); this.emit(`${dn} = ${dn} * ${this.src(s, b, true)};`); this.flag = { kind: 'expr', expr: dn, bits: b, signedFlag: true } }
        else if (d.kind === 'mem') { const lv = this.mem(d, b, true); this.emit(`${lv} = ${lv} * ${this.src(s, b, true)};`); this.flag = { kind: 'expr', expr: lv, bits: b, signedFlag: true } }
        else return this.fail('imul 目标不支持：' + insn.raw)
        return
      }
      if (ops.length === 3) {
        const [imm, s, d] = ops
        if (d.kind !== 'reg') return this.fail('三操作数 imul 的目标必须是寄存器：' + insn.raw)
        this.emit(`${this.dst(d.reg)} = ${this.src(s, bits, true)} * ${this.src(imm, bits, true)};`)
        this.flag = { kind: 'expr', expr: this.dst(d.reg), bits, signedFlag: true }
        return
      }
      if (ops.length === 1) {
        const T = bits === 64 ? 'long' : 'int'
        const an = this.var(bits === 64 ? 'rax' : 'eax')
        this.emit(`{ long long __p = (long long)${an} * (long long)${this.src(ops[0], bits, true)}; ${an} = (${T})__p; }`)
        this.flag = { kind: 'expr', expr: an, bits, signedFlag: true }
        return
      }
      return this.fail('imul 形式不支持：' + insn.raw)
    }
    if (/^(idiv|div)/.test(mn)) {
      const signed = mn.startsWith('idiv')
      const b = bits
      const rhs = this.src(ops[0], b, signed)
      const T = ctype(b, signed)
      if (b === 64) {
        const rdx = this.var('rdx'); const rax = this.var('rax')
        if (signed) this.emit(`{ __int128 __dv = ((__int128)${rdx} << 64) | (unsigned long)${rax}; ${rax} = (long)(__dv / (long)(${rhs})); ${rdx} = (long)(__dv % (long)(${rhs})); }`)
        else this.emit(`{ unsigned __int128 __dv = ((unsigned __int128)(unsigned long)${rdx} << 64) | (unsigned long)${rax}; ${rax} = (long)(__dv / (unsigned long)(${rhs})); ${rdx} = (long)(__dv % (unsigned long)(${rhs})); }`)
      } else {
        const rdx = this.var('edx'); const eax = this.var('eax')
        // edx:eax is the 64-bit dividend — exactly as the hardware sees it.
        this.emit(`{ ${signed ? 'long long' : 'unsigned long long'} __dv = ((${signed ? 'long long' : 'unsigned long long'})${rdx} << 32) | (unsigned int)${eax}; ${eax} = (${T})(__dv / (${T})(${rhs})); ${rdx} = (${T})(__dv % (${T})(${rhs})); }`)
      }
      this.flag = null
      this.notes.push('idiv/div 已翻译为 C 的 / 和 %（商 → %eax/%rax，余数 → %edx/%rdx）')
      return
    }
    const sh = mn.match(/^(sal|shl|sar|shr)([bwlq])?$/)
    if (sh) {
      const opName = sh[1]
      const b = bits
      // AT&T：`shll $2, %eax` / `shll %cl, %eax` 两个操作数；`shll %eax`（移位 1）只有目标
      const [maybeCnt, maybeDst] = ops.length >= 2 ? ops : [null, ops[0]]
      const cnt = maybeCnt || { kind: 'imm', value: 1, text: '$1' }
      const d = maybeDst
      if (!d || d.kind !== 'reg') return this.fail('移位指令的目标必须是寄存器：' + insn.raw)
      let cntExpr
      if (cnt.kind === 'imm') cntExpr = String(cnt.value)
      else if (cnt.kind === 'reg' && cnt.reg === 'cl') cntExpr = `(${this.var('ecx')} & 31)`
      else cntExpr = this.src(cnt, 8, false)
      const dn = this.dst(d.reg)
      // 逻辑移位：先转成无符号类型再移，避免有符号右移补符号位
      const ut = ctype(b, false)   // unsigned int / unsigned long / …
      if (opName === 'sal' || opName === 'shl') this.emit(`${dn} = (${ctype(b, true)})((${ut})${dn} << ${cntExpr});`)
      else if (opName === 'sar') this.emit(`${dn} = ${dn} >> ${cntExpr};`)
      else this.emit(`${dn} = (${ctype(b, true)})((${ut})${dn} >> ${cntExpr});`)
      this.flag = { kind: 'expr', expr: dn, bits: b, signedFlag: true }
      return
    }
    return this.fail('暂不支持的指令：' + insn.raw)
  }

  call(insn) {
    const t = insn.ops[0]
    if (!t) return this.fail('call 缺少目标：' + insn.raw)
    if (t.indirect) return this.fail('不支持间接调用（函数指针）：' + insn.raw)
    const name = t.symbol || t.text
    if (name === '__main' || name === '_GLOBAL_OFFSET_TABLE_') return
    if (name === 'memset' || name === 'memcpy') return this.fail(`含库函数 ${name} 的调用暂不还原：${insn.raw}`)
    const args = this.collectArgs()
    const rax = this.vars.rax
    const call = `${name}(${args.join(', ')})`
    this.emit(rax ? `${rax.name} = ${call};` : `${call};`)
    this.extCalls.add(name)
    // after a call the argument registers no longer hold the incoming parameters
    for (const p of PARAM_REGS) this.clobbered.add(p)
    this.touched.clear()
    this.flag = null
  }
}

function cLabel(name) { return String(name || 'L').replace(/^\.L/, 'L').replace(/[^\w]/g, '_') }

/** 参数顺序：System V 参数寄存器在前（%rdi,%rsi,%rdx,%rcx,%r8,%r9），
 *  其余「读前未写」的寄存器按 %rax,%rbx,%rcx,%rdx…（即 a,b,c,d 的命名顺序）。 */
const REG_ORDER = ['rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15']
function paramOrder(p) {
  const i = PARAM_REGS.indexOf(p)
  if (i >= 0) return i
  const j = REG_ORDER.indexOf(p)
  return 10 + (j < 0 ? 99 : j)
}

// ---------------------------------------------------------------------------
// 结构化：把「goto 标号」还原成 if / if-else / 三目 / while
//
// 这只是「读起来像 C」的后处理：语义与 goto 版完全等价（同样是逐一对应的）。
// 只处理试卷里常见的 3 种形状，其它形状原样保留 goto，避免猜错。
// ---------------------------------------------------------------------------

/** 一段是「只含标号」的空行？ */
function isLabelLine(s) { return /^[A-Za-z_]\w*:$/.test(s) }

/**
 * @param {string[]} stmts 每条已生成的 C 语句（可能含 `L2:` 标号行和 `goto L2;`）。
 * @returns {string[]} 结构化后的行（嵌套语句以空格缩进前缀表示）。
 */
function structure(stmts) {
  let lines = stmts.slice()

  // 片段末尾的 `.L2:` 常常是「跳转出口」：解析后它没有后续指令就丢了，
  // 于是 `goto L2;` 指向未定义的标号。统一记成 __END__（函数末尾）。
  const defined = new Set(lines.filter(isLabelLine).map((s) => s.slice(0, -1)))
  const undef = new Set()
  const gotoRe = /\bgoto (\w+);/
  for (const s of lines) {
    const m = s.match(gotoRe)
    if (m && !defined.has(m[1])) undef.add(m[1])
  }
  if (undef.size) {
    lines = lines.map((s) => s.replace(gotoRe, (all, t) => (undef.has(t) ? 'goto __END__;' : all)))
    lines.push('__END__:')
  }

  // 反复重写到不再变化（每轮消掉一个模式）
  const original = stmts.slice()
  for (let round = 0; round < 16; round++) {
    const before = lines.join('\n')
    lines = onePass(lines)
    if (lines.join('\n') === before) break
  }
  // 收尾：去掉剩下的 __END__ 标号
  lines = lines.filter((s) => s !== '__END__:')

  // 校验：结构化结果必须语法上自洽（花括号/圆括号配平、没有孤立 label、不留 goto），
  // 否则说明碰到了手写 goto 形状（例如二分查找的多个交界跳转），一律退回原 goto 版本。
  if (!validStructured(lines)) return original
  return lines

  /** 结构化的结果是否合法：括号配平 + 没有游离的 label / goto / do 无 while 等。 */
  function validStructured(ls) {
    let depth = 0
    let openDo = 0
    for (let i = 0; i < ls.length; i++) {
      const s = ls[i].trim()
      if (/^[A-Za-z_]\w*:$/.test(s)) return false       // 结构化后不该再有孤立标号
      if (/^goto /.test(s)) return false                  // 不该再有 goto
      if (/^if\s*\(.+\)\s*\{\s*$/.test(s)) { depth++; continue }
      if (s === '} else {') { if (depth <= 0) return false; continue }
      if (s === '}' || /^\} while \(/.test(s)) {
        if (depth <= 0) return false
        depth--
        if (/^\} while \(/.test(s)) openDo--
        continue
      }
      if (s === 'do {') { openDo++; depth++; continue }
      if (/^(while|for)\s*\(.*\)\s*\{$/.test(s)) { depth++; continue }
      if (s === '} else {') continue
      // 单行 if (...) stmt;  或普通语句
      if (/^if\s*\(/.test(s)) {
        if (s.endsWith('{')) depth++
        continue
      }
      // 括号（圆括号）配平
      const opens = (s.match(/\(/g) || []).length
      const closes = (s.match(/\)/g) || []).length
      if (opens !== closes) return false
    }
    return depth === 0 && openDo === 0
  }

  function onePass(ls) {
    // --- 模式 0：单分支（编译器常见的「条件跳 + 跳到结尾」形状）--------------
    //   if (C) goto L1;      →   if (C) {
    //   goto __END__;              <body>
    //   L1:                    }
    //   <body>
    for (let i = 0; i + 2 < ls.length; i++) {
      const m = ls[i].match(/^if \((.+)\) goto (\w+);$/)
      if (!m) continue
      if (ls[i + 1] !== 'goto __END__;') continue
      const [, cond, label] = m
      const li = ls.findIndex((s, k) => k > i && s === label + ':')
      if (li < 0) continue
      const body = []
      let k = li + 1
      for (; k < ls.length; k++) {
        if (isLabelLine(ls[k])) break
      }
      body.push(...ls.slice(li + 1, k))
      if (!body.length) continue
      if (body.some((s) => /^goto /.test(s))) continue
      const out = [...ls.slice(0, i), `if (${cond}) {`, ...body, '}', ...ls.slice(k)]
      return out
    }

    // --- 模式 0b：条件跳到结尾（编译器常见的「if (!C) { 余下全部 }」形状）----
    //   if (C) goto __END__;   →   if (!C) {
    //   <rest…>                       <rest…>
    //                             }
    for (let i = 0; i < ls.length - 1; i++) {
      const m = ls[i].match(/^if \((.+)\) goto __END__;$/)
      if (!m) continue
      const rest = ls.slice(i + 1)
      if (!rest.length) continue
      if (rest.some((s) => /^goto /.test(s) || isLabelLine(s))) continue
      const neg = negateCond(m[1])
      return [...ls.slice(0, i), `if (${neg}) {`, ...rest, '}']
    }

    // --- 模式 1：单分支 if -------------------------------------------------
    //   if (C) goto L1;        →   if (C) {
    //   <then body>                   <then body>
    //   L1:                       }
    //   <rest>                    <rest>
    for (let i = 0; i < ls.length; i++) {
      const m = ls[i].match(/^if \((.+)\) goto (\w+);$/)
      if (!m) continue
      const [, cond, label] = m
      const li = ls.findIndex((s, k) => k > i && s === label + ':')
      if (li < 0) continue
      // 只有在 then 分支是顺序执行（没有 goto 跳出）、且标号在紧邻位置后面时才重写
      const thenBody = ls.slice(i + 1, li)
      if (thenBody.some((s) => /^goto /.test(s))) continue
      if (!thenBody.length) continue
      // `if (C) goto L1;` 是「C 成立就跳过 thenBody」→ 真正的条件要取反
      const open = `if (${negateCond(cond)}) {`
      const out = [...ls.slice(0, i), open, ...thenBody.map((s) => s), '}', ...ls.slice(li + 1)]
      return out
    }

    // --- 模式 2：if-else ---------------------------------------------------
    //   if (C) goto L1;   L2: ... (没有)   →   if (C) { ... } else { ... }
    //   <then>  goto L2;
    //   L1:  <else>  L2:
    for (let i = 0; i < ls.length; i++) {
      const m = ls[i].match(/^if \((.+)\) goto (\w+);$/)
      if (!m) continue
      const [, cond, label] = m
      // 找 `goto X;` 紧跟的 else 区域
      let j = i + 1
      let thenEnd = -1
      for (; j < ls.length; j++) {
        const g = ls[j].match(/^goto (\w+);$/)
        if (g) { thenEnd = j; break }
        if (isLabelLine(ls[j])) break
      }
      if (thenEnd < 0) continue
      const elseTarget = ls[thenEnd].match(/^goto (\w+);$/)[1]
      const li = ls.findIndex((s, k) => k > thenEnd && s === label + ':')
      const ei = ls.findIndex((s, k) => k > thenEnd && s === elseTarget + ':')
      if (li < 0 || ei < 0) continue
      if (ei < li) continue // 期望顺序：L1(else 起点) 在前，再 L2(合并点)
      const thenBody = ls.slice(i + 1, thenEnd)
      const elseBody = ls.slice(li + 1, ei)
      if (elseBody.some((s) => /^goto /.test(s))) continue
      if (thenBody.some((s) => /^goto /.test(s))) continue
      const out = [
        ...ls.slice(0, i),
        `if (${cond}) {`,
        ...thenBody,
        '} else {',
        ...elseBody,
        '}',
        ...ls.slice(ei + 1),
      ]
      return out
    }

    // --- 模式 3：while 循环 -------------------------------------------------
    //   L1:  if (C) goto L2;   →   while (!(C)) {
    //        <body>                    <body>
    //        goto L1;                }    （L2: 之后是循环出口）
    //   L2:
    for (let i = 0; i + 2 < ls.length; i++) {
      if (!isLabelLine(ls[i])) continue
      const head = ls[i].slice(0, -1)
      const m = ls[i + 1].match(/^if \((.+)\) goto (\w+);$/)
      if (!m) continue
      const cond = m[1]
      const exit = m[2]
      const exitIdx = ls.findIndex((s, k) => k > i + 1 && s === exit + ':')
      if (exitIdx < 0) continue
      const body = ls.slice(i + 2, exitIdx)
      if (body.length < 2) continue
      if (body[body.length - 1] !== `goto ${head};`) continue
      const innerBody = body.slice(0, -1)
      if (innerBody.some((s) => /^goto /.test(s))) continue
      const neg = negateCond(cond)
      const out = [
        ...ls.slice(0, i),
        `while (${neg}) {`,
        ...innerBody,
        '}',
        ...ls.slice(exitIdx + 1),
      ]
      return out
    }

    // --- 模式 3b：轮转后的 while（测试在底部）-----------------------------
    //   goto L1;            →   while (C) {
    //   L2: <body>                    <body>
    //   L1: if (C) goto L2;       }
    for (let i = 0; i + 3 < ls.length; i++) {
      const jm = ls[i].match(/^goto (\w+);$/)
      if (!jm) continue
      const test = jm[1]
      if (!isLabelLine(ls[i + 1])) continue
      const bodyLabel = ls[i + 1].slice(0, -1)
      const testIdx = ls.findIndex((s, k) => k > i + 1 && s === test + ':')
      if (testIdx < 0) continue
      const m = ls[testIdx + 1] && ls[testIdx + 1].match(/^if \((.+)\) goto (\w+);$/)
      if (!m || m[2] !== bodyLabel) continue
      const body = ls.slice(i + 2, testIdx)
      if (!body.length) continue
      if (body.some((s) => /^goto /.test(s))) continue
      const out = [
        ...ls.slice(0, i),
        `while (${m[1]}) {`,
        ...body,
        '}',
        ...ls.slice(testIdx + 2),
      ]
      return out
    }

    // --- 模式 3d：入口先跳到测试处（while 的 gcc 布局）---------------------
    //   goto L2;              →   while (C) {
    //   L3:  <body>                    <body>
    //   L2:  <测试语句>            }
    //        if (C) goto L3;
    for (let i = 0; i + 3 < ls.length; i++) {
      const jm = ls[i].match(/^goto (\w+);$/)
      if (!jm) continue
      const test = jm[1]
      if (!isLabelLine(ls[i + 1])) continue
      const bodyLabel = ls[i + 1].slice(0, -1)
      const testIdx = ls.findIndex((s, k) => k > i + 1 && s === test + ':')
      if (testIdx < 0) continue
      // 测试块可以从 L2: 后的若干条语句开始，最后一条是 if (C) goto L3;
      let branchIdx = -1
      for (let k = testIdx + 1; k < ls.length; k++) {
        const m = ls[k].match(/^if \((.+)\) goto (\w+);$/)
        if (m && m[2] === bodyLabel) { branchIdx = k; break }
        if (isLabelLine(ls[k])) break
        if (/^goto /.test(ls[k])) break
      }
      if (branchIdx < 0) continue
      const testStmts = ls.slice(testIdx + 1, branchIdx)
      const branch = ls[branchIdx].match(/^if \((.+)\) goto (\w+);$/)
      // 测试语句（如 movslq 写 %rdx 供比较用）不能安全地塞进 while 的条件里，
      // 于是写成 for (;;) { 测试…; if (!C) break; 循环体 }
      if (branchIdx - testIdx < 2) continue
      const body = ls.slice(i + 2, testIdx)
      if (!body.length) continue
      if (body.some((s) => /^goto /.test(s) || isLabelLine(s))) continue
      const tail = ls.slice(branchIdx + 1)
      const out = [
        ...ls.slice(0, i),
        'for (;;) {',
        ...testStmts,
        `if (${negateCond(branch[1])}) break;`,
        ...body,
        '}',
        ...tail,
      ]
      return out
    }

    // --- 模式 3c：do-while（测试在底部，条件跳回上方）----------------------
    //   L1:  <body>          →   do {
    //        if (C) goto L1;         <body>
    //                             } while (C);
    for (let i = 0; i < ls.length; i++) {
      if (!isLabelLine(ls[i])) continue
      const head = ls[i].slice(0, -1)
      // 找到跳回该标号的最后一条语句
      let bi = -1
      for (let k = i + 1; k < ls.length; k++) {
        const m = ls[k].match(/^if \((.+)\) goto (\w+);$/)
        if (m && m[2] === head) { bi = k; break }
        if (isLabelLine(ls[k])) break
      }
      if (bi < 0) continue
      const body = ls.slice(i + 1, bi)
      if (!body.length) continue
      if (body.some((s) => /^goto /.test(s) || isLabelLine(s))) continue
      const m = ls[bi].match(/^if \((.+)\) goto (\w+);$/)
      const out = [...ls.slice(0, i), 'do {', ...body, `} while (${m[1]});`, ...ls.slice(bi + 1)]
      return out
    }

    // --- 模式 4：尾跳转合并点（if (...) goto L; ... L:）已由模式 1 处理。
    //     只剩单纯前向 goto 的 fall-through 分支：原样保留。
    return ls
  }
}

/** 取反一个条件表达式（只处理简单比较，其它情况用 !(...)）。 */
function negateCond(cond) {
  const m = cond.match(/^(.+?)\s*(==|!=|<=|>=|<|>)\s*(.+)$/)
  if (m) {
    const [, a, op, b] = m
    const flip = { '==': '!=', '!=': '==', '<=': '>', '>=': '<', '<': '>=', '>': '<=' }[op]
    return `${a} ${flip} ${b}`
  }
  return `!(${cond})`
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function asmToC(source) {
  const text = String(source ?? '').trim()
  if (!text) return { ok: false, error: '汇编代码不能为空。' }
  if (/\b(DWORD|QWORD|BYTE|WORD)\s+PTR\b/i.test(text) || /\bptr\s*\[/i.test(text)) {
    return { ok: false, error: '这看起来是 Intel 语法的反汇编（如 DWORD PTR [rbp-4]）。本插件采用课本的 AT&T 语法：源操作数在前、目的操作数在后，寄存器带 %，立即数带 $。' }
  }
  if (!/%[a-z]/i.test(text)) {
    return { ok: false, error: '没有找到带 % 的寄存器名。请粘贴 AT&T 语法的汇编（gcc -Og -S 的输出）。' }
  }
  const { functions, data } = parseAsmListing(text)
  if (!functions.length) return { ok: false, error: '没有找到任何函数或指令。' }

  let ci = 0
  for (const [name, d] of data) {
    d.cName = /^\.L/.test(name) ? (d.kind === 'string' ? `str_${++ci}` : `data_${++ci}`) : name.replace(/[^\w]/g, '_')
  }

  const results = []
  for (const fn of functions) {
    const t = new Translator(fn, data)
    const r = t.run()
    if (!r) {
      results.push({ name: fn.name, ok: false, error: t.error || '无法还原', assembly: fn.insns.map((i) => i.raw) })
    } else {
      results.push({ name: fn.name, ok: true, signature: r.signature, body: r.body, mapping: r.mapping, externalCalls: [...t.extCalls], notes: [...new Set(t.notes)] })
    }
  }
  const okResults = results.filter((r) => r.ok)
  if (!okResults.length) {
    return { ok: false, error: results[0].error || '这段汇编暂时无法自动还原为 C。', functions: results }
  }

  const chunks = []
  // Declarations for functions called but not defined in the pasted listing.
  const defined = new Set(okResults.map((r) => r.name))
  const decls = new Map() // name -> prototype text (inferred from a matching parameter signature when possible)
  for (const r of okResults) for (const c of r.externalCalls) if (!defined.has(c) && !decls.has(c)) decls.set(c, null)
  for (const n of decls.keys()) {
    // If exactly one defined function's call signature starts with the same name convention, reuse its parameter list shape.
    decls.set(n, `long ${n}(); /* 原型未知：请按原 C 文件补全参数与返回类型 */`)
  }
  const KNOWN = {
    printf: 'int printf(const char *, ...);', puts: 'int puts(const char *);', putchar: 'int putchar(int);',
    strlen: 'unsigned long strlen(const char *);', strcmp: 'int strcmp(const char *, const char *);',
    strcpy: 'char *strcpy(char *, const char *);', malloc: 'void *malloc(unsigned long);', free: 'void free(void *);',
  }
  for (const n of decls.keys()) chunks.push(KNOWN[n] || decls.get(n))
  for (const [, d] of data) {
    if (!d.cName) continue
    if (d.kind === 'string') chunks.push(`static const char ${d.cName}[] = ${cStringLiteral(d.value || '')};`)
    else if (d.kind === 'int') chunks.push(`int ${d.cName} = ${d.value || 0};`)
    else if (d.kind === 'long') chunks.push(`long ${d.cName} = ${d.value || 0};`)
    else chunks.push(`char ${d.cName}[1]; /* 未初始化数据 */`)
  }
  if (chunks.length) chunks.push('')
  for (const r of okResults) {
    chunks.push(r.signature)
    chunks.push('{')
    chunks.push(...r.body)
    chunks.push('}')
    chunks.push('')
  }
  const c = chunks.join('\n').trimEnd() + '\n'
  const instructions = okResults.flatMap((r) => r.mapping.filter((m) => m.c).map((m) => ({ text: m.asm, note: m.c })))
  const failed = results.filter((r) => !r.ok)
  const summary = `已还原 ${okResults.length} 个函数：${okResults.map((r) => r.name).join('、')}。${failed.length ? `另有 ${failed.length} 个函数（${failed.map((f) => f.name).join('、')}）超出自动还原范围，原因见下。` : ''}`
  const notes = [...new Set([...okResults.flatMap((r) => r.notes || []), ...failed.map((f) => `${f.name}：${f.error}`)])]
  return { ok: true, c, functions: results, instructions, notes, summary }
}
