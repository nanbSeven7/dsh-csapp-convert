/**
 * csapp-convert — AT&T (GNU) assembly explainer.
 *
 * Pure functions: `explainListing(asm, { source?, sourceMap? })` returns
 * { summary, functions, registers, lines: [{ kind, text, note, line? }] }.
 * `kind` is 'blank' | 'label' | 'directive' | 'insn' | 'comment' | 'other'.
 * The wording follows 袁春风《计算机系统基础》第3版 (IA-32/x86-64 + Linux + GCC).
 */

// ---------------------------------------------------------------------------
// Registers
// ---------------------------------------------------------------------------

/** Every register name → its 64-bit parent. */
export const REG_PARENT = {
  rax: 'rax', eax: 'rax', ax: 'rax', al: 'rax', ah: 'rax',
  rbx: 'rbx', ebx: 'rbx', bx: 'rbx', bl: 'rbx', bh: 'rbx',
  rcx: 'rcx', ecx: 'rcx', cx: 'rcx', cl: 'rcx', ch: 'rcx',
  rdx: 'rdx', edx: 'rdx', dx: 'rdx', dl: 'rdx', dh: 'rdx',
  rsi: 'rsi', esi: 'rsi', si: 'rsi', sil: 'rsi',
  rdi: 'rdi', edi: 'rdi', di: 'rdi', dil: 'rdi',
  rbp: 'rbp', ebp: 'rbp', bp: 'rbp', bpl: 'rbp',
  rsp: 'rsp', esp: 'rsp', sp: 'rsp', spl: 'rsp',
  r8: 'r8', r8d: 'r8', r8w: 'r8', r8b: 'r8',
  r9: 'r9', r9d: 'r9', r9w: 'r9', r9b: 'r9',
  r10: 'r10', r10d: 'r10', r10w: 'r10', r10b: 'r10',
  r11: 'r11', r11d: 'r11', r11w: 'r11', r11b: 'r11',
  r12: 'r12', r12d: 'r12', r12w: 'r12', r12b: 'r12',
  r13: 'r13', r13d: 'r13', r13w: 'r13', r13b: 'r13',
  r14: 'r14', r14d: 'r14', r14w: 'r14', r14b: 'r14',
  r15: 'r15', r15d: 'r15', r15w: 'r15', r15b: 'r15',
  rip: 'rip', eip: 'rip',
  xmm0: 'xmm0', xmm1: 'xmm1', xmm2: 'xmm2', xmm3: 'xmm3', xmm4: 'xmm4', xmm5: 'xmm5', xmm6: 'xmm6', xmm7: 'xmm7',
}

const REG_ROLE = {
  rax: '累加器，常放函数返回值',
  rdi: '按约定常用来传第 1 个参数',
  rsi: '按约定常用来传第 2 个参数',
  rdx: '按约定常用来传第 3 个参数；idiv 时放余数',
  rcx: '按约定常用来传第 4 个参数',
  r8: '按约定常用来传第 5 个参数',
  r9: '按约定常用来传第 6 个参数',
  r10: '调用者保存的临时寄存器',
  r11: '调用者保存的临时寄存器',
  rbx: '被调用者保存寄存器（用到它须先保存）',
  rbp: '帧指针（被调用者保存寄存器）',
  rsp: '栈顶指针',
  r12: '被调用者保存寄存器',
  r13: '被调用者保存寄存器',
  r14: '被调用者保存寄存器',
  r15: '被调用者保存寄存器',
  rip: '程序计数器（下一条指令的地址）',
}

export const REG_BITS = {
  r8: 64, r9: 64, r10: 64, r11: 64, r12: 64, r13: 64, r14: 64, r15: 64,
  rax: 64, rbx: 64, rcx: 64, rdx: 64, rsi: 64, rdi: 64, rbp: 64, rsp: 64, rip: 64,
  eax: 32, ebx: 32, ecx: 32, edx: 32, esi: 32, edi: 32, ebp: 32, esp: 32, eip: 32,
  r8d: 32, r9d: 32, r10d: 32, r11d: 32, r12d: 32, r13d: 32, r14d: 32, r15d: 32,
  ax: 16, bx: 16, cx: 16, dx: 16, si: 16, di: 16, bp: 16, sp: 16,
  r8w: 16, r9w: 16, r10w: 16, r11w: 16, r12w: 16, r13w: 16, r14w: 16, r15w: 16,
  al: 8, bl: 8, cl: 8, dl: 8, ah: 8, bh: 8, ch: 8, dh: 8, sil: 8, dil: 8, bpl: 8, spl: 8,
  r8b: 8, r9b: 8, r10b: 8, r11b: 8, r12b: 8, r13b: 8, r14b: 8, r15b: 8,
}

export function isRegister(token) {
  return Object.prototype.hasOwnProperty.call(REG_PARENT, String(token).trim().toLowerCase())
}

/** 试卷默认的变量 ↔ 寄存器映射（a→%eax, b→%ebx, c→%ecx, d→%edx）。 */
const EXAM_VAR_FOR = { rax: 'a', rbx: 'b', rcx: 'c', rdx: 'd' }

/**
 * 从 C 源码里粗略抽出变量名列表（`int a, b;` / `int s = 0;` / 函数形参）。
 * 只用于「变量↔寄存器」标注的提示，不必精确。
 */
function namesFromCSource(source) {
  const names = []
  const add = (n) => { if (n && !names.includes(n)) names.push(n) }
  const text = String(source || '')
  // 形参：`int f(int a, int b)` / `int f(int n)`
  const sig = text.match(/^[\w\s\*]+\b[A-Za-z_]\w*\s*\(([^)]*)\)/m)
  if (sig) for (const p of sig[1].split(',')) {
    const m = p.match(/([A-Za-z_]\w*)\s*$/)
    if (m) add(m[1])
  }
  // 声明行：`int a, b;` / `int s = 0, t;`
  const re = /(?:^|[;{}\n])\s*(?:const\s+|static\s+|register\s+|volatile\s+)*(?:unsigned\s+|signed\s+)?(?:char|short|int|long|float|double|size_t|bool|_Bool)\s+([^;]+);/g
  let m
  while ((m = re.exec(text))) {
    for (const part of m[1].split(',')) {
      const v = part.match(/^\s*\*?\s*([A-Za-z_]\w*)/)
      if (v) add(v[1])
    }
  }
  return names
}

/**
 * 推断「寄存器 → 变量名」的对照：
 *   - 若调用方给了 `opts.varNames`（gcc -fverbose-asm 的逐条 `# 变量` 注释，最准确），优先用它；
 *   - 否则 %rdi/%rsi/%rdx/%rcx/%r8/%r9 按 System V 顺序用 C 源码的形参名（否则 a/b/c/d/e/f），
 *     其余 %eax/%ebx/%ecx/%edx 用试卷默认映射 a/b/c/d。
 * 只在真正用到的寄存器上给出对照。
 */
export function inferVarMap(asm, opts = {}) {
  const source = typeof opts.source === 'string' ? opts.source : ''
  const cNames = opts.cNames || (source ? namesFromCSource(source) : [])
  const used = new Set()
  for (const line of String(asm || '').split('\n')) {
    const { code } = stripComment(line)
    const t = code.trim()
    if (!t || t.startsWith('.') || t.endsWith(':')) continue
    for (const m of t.matchAll(/%([a-z0-9]+)/gi)) {
      const p = REG_PARENT[m[1].toLowerCase()]
      if (p) used.add(p)
    }
  }
  const map = new Map()
  const given = opts.varNames
  if (given && typeof given.forEach === 'function') {
    for (const [p, v] of given) if (used.has(p) && v) map.set(p, String(v))
  }
  const abi = ['rdi', 'rsi', 'rdx', 'rcx', 'r8', 'r9']
  const putAbi = () => {
    abi.forEach((p, i) => {
      if (map.has(p) || !used.has(p)) return
      const cn = cNames[i] && !['main', 'void'].includes(cNames[i]) && !/^(int|char|long|short)$/.test(cNames[i]) ? cNames[i] : null
      map.set(p, cn || String.fromCharCode(97 + i))
    })
  }
  const putExam = () => {
    for (const [p, v] of Object.entries(EXAM_VAR_FOR)) {
      if (map.has(p) || !used.has(p)) continue
      map.set(p, v)
    }
  }
  if (cNames.length) {
    // 有 C 源码：先按 System V 形参顺序（%rdi/%rsi/… → 第 1/2/… 个形参），再用试卷默认映射
    putAbi(); putExam()
  } else {
    // 没给源码：优先试卷默认映射 a→%eax, b→%ebx, c→%ecx, d→%edx，再按 ABI 兜底
    putExam(); putAbi()
  }
  // 避免同一个变量名同时指向两个寄存器（先到的优先）
  const taken = new Map()
  for (const [p, v] of [...map]) {
    if (taken.has(v) && taken.get(v) !== p) map.delete(p)
    else taken.set(v, p)
  }
  return map
}

/** 变量名显示：`retval` → 「函数返回值」，其余照原样。 */
function varLabel(name) {
  return name === 'retval' ? '函数返回值' : `变量 ${name}`
}

/**
 * 这条指令出现了哪些寄存器 → 附一句「变量↔寄存器」提示。
 *
 * 标注分两种：
 *   - 该寄存器就是某个变量的「家」（与全局的 变量 ↔ 寄存器 对照一致）→ `%edi ↔ 变量 a`
 *   - 只是这条指令临时把某个变量的值搬到这个寄存器（如 cmov 写 %eax）→ `%eax ← 变量 a 的值`
 * 这样不会和全局对照打架（例如 max 里 %eax 只是返回值，不是变量 a 的家）。
 *
 * @param {Array} ops 解析后的操作数
 * @param {string[]} tokens 原始操作数文本
 * @param {Map<string,string>} varMap 父寄存器 → 变量名（已去重的全局对照）
 * @param {Array<string|null>} [perOp] 与 tokens 对齐的变量名（gcc -fverbose-asm 的逐操作数注释）
 */
function registerVarHint(ops, tokens, varMap, perOp) {
  const found = []
  const add = (r, nm) => {
    const reg = String(r || '').toLowerCase()
    const p = REG_PARENT[reg]
    if (!p) return
    const canonical = varMap.has(p) ? varMap.get(p) : null
    const value = nm || canonical
    if (!value) return
    const prev = found.find((x) => x.p === p)
    if (prev) { if (!prev.value) prev.value = value; return }
    found.push({ p, r: reg, canonical, value })
  }
  for (let i = 0; i < (tokens || []).length; i++) {
    const tok = String(tokens[i] || '')
    const nm = perOp && perOp[i] ? perOp[i] : null
    for (const m of tok.matchAll(/%([a-z0-9]+)/gi)) add(m[1], nm)
  }
  for (const op of ops || []) {
    if (!op) continue
    if (op.kind === 'reg') add(op.reg, null)
    if (op.kind === 'mem') { if (op.base) add(op.base, null); if (op.index) add(op.index, null) }
  }
  if (!found.length) return ''
  const parts = found.map((x) => {
    if (x.canonical) return `%${x.r} ↔ ${varLabel(x.canonical)}`
    return `%${x.r} ← ${varLabel(x.value)} 的值`
  })
  return '【' + parts.join('，') + '】'
}

function regRole(reg) {
  const p = REG_PARENT[reg.toLowerCase()]
  return p ? (REG_ROLE[p] || '') : ''
}

// ---------------------------------------------------------------------------
// Operand parsing (AT&T syntax: source first, destination last)
// ---------------------------------------------------------------------------

/**
 * Parse one AT&T operand.
 * @returns {{kind:'reg'|'imm'|'mem'|'indirect'|'label', reg?:string, value?:number, text:string, base?:string, index?:string, scale?:number, disp?:number, symbol?:string}}
 */
export function parseOperand(raw) {
  const text = raw.trim()
  let m
  if (text.startsWith('$')) {
    const v = text.slice(1).trim()
    const num = Number(v)
    return { kind: 'imm', text, value: Number.isFinite(num) ? num : undefined }
  }
  if ((m = text.match(/^\*\s*(.+)$/))) {
    // indirect jump/call: *%rax or *(%rax,%rcx,8)
    return { ...parseOperand(m[1]), indirect: true, text }
  }
  if ((m = text.match(/^%([a-z0-9]+)$/i))) {
    return { kind: 'reg', reg: m[1].toLowerCase(), text }
  }
  if (text.includes('(') && text.endsWith(')')) {
    const open = text.indexOf('(')
    const head = text.slice(0, open).trim()
    const inner = text.slice(open + 1, -1)
    const parts = inner.split(',').map((s) => s.trim())
    let base; let index; let scale = 1
    if (parts[0]) base = parts[0].replace('%', '').toLowerCase()
    if (parts[1]) index = parts[1].replace('%', '').toLowerCase()
    if (parts[2]) scale = Number(parts[2]) || 1
    let disp; let symbol
    if (head === '') disp = 0
    else if (/^-?(0x[0-9a-f]+|\d+)$/i.test(head)) disp = Number(head)
    else {
      // symbol or symbol+disp
      const sm = head.match(/^([A-Za-z_.$][\w.$]*)\s*(?:([+-])\s*(0x[0-9a-f]+|\d+))?$/i)
      if (sm) { symbol = sm[1]; disp = sm[3] ? Number(sm[3]) * (sm[2] === '-' ? -1 : 1) : 0 }
      else { symbol = head; disp = 0 }
    }
    return { kind: 'mem', text, base, index, scale, disp, symbol }
  }
  if ((m = text.match(/^([A-Za-z_.$][\w.$]*)(?:([+-])(0x[0-9a-f]+|\d+))?$/i))) {
    return { kind: 'label', text, symbol: m[1] }
  }
  return { kind: 'other', text }
}

/** Human-readable effective-address explanation for a memory operand. */
export function describeMem(op) {
  const terms = []
  if (op.base) terms.push(op.base === 'rip' ? '下一条指令的地址(%rip)' : `%${op.base}`)
  if (op.index) terms.push(`${op.scale && op.scale !== 1 ? op.scale + '×' : ''}%${op.index}`)
  let addr = terms.join(' + ')
  if (op.symbol) addr = (addr ? op.symbol + ' + ' + addr : op.symbol)
  const d = op.disp || 0
  if (d !== 0) addr = addr ? `${addr} ${d > 0 ? '+' : '-'} ${Math.abs(d)}` : String(d)
  if (!addr) addr = '0'
  // The suffix letters live in the mnemonic (movl → l), not on the operand.
  // Two-letter conversions name the SOURCE width first: movzbl reads a byte.
  const fam = String(op.mnemonicFamily || '')
  const conv = fam.match(/^mov[zs]([bwlq])([bwlq])$/)
  const ms = fam.match(/([bwlq])$/)
  const sizeBits = { b: 8, w: 16, l: 32, q: 64 }[conv ? conv[1] : (ms ? ms[1] : '')] || 32
  const isLea = /^lea/.test(fam)
  const access = isLea ? '' : `，从该地址读取/写入 ${sizeBits / 8} 字节（${sizeBits} 位）`
  const parts = [`有效地址 = ${addr}`]
  if (isLea) parts.push('只算地址，不访问内存')
  else if (op.base === 'rsp' || op.base === 'rbp') parts.push('这是栈帧中的局部变量 / 保存的寄存器')
  else if (op.base === 'rip' || op.symbol) parts.push('按符号访问全局变量、字符串常量或静态数据')
  else parts.push('通过指针访问内存')
  return `${parts[0]}（${parts.slice(1).join('；')}${access}）`
}

// ---------------------------------------------------------------------------
// Mnemonic knowledge base
// ---------------------------------------------------------------------------

const SIZE_NAME = { b: '字节(8位)', w: '字(16位)', l: '双字(32位)', q: '四字(64位)' }
const SIZE_REG = { b: '8 位', w: '16 位', l: '32 位', q: '64 位' }

/** Mnemonics that are complete as written (their last letter is not a size suffix). */
const NO_SUFFIX = new Set(['imul', 'idiv', 'div', 'mul', 'shl', 'shr', 'sal', 'sar', 'rol', 'ror', 'inc', 'dec', 'neg', 'not',
  'call', 'push', 'pop', 'jmp', 'ret', 'leave', 'cltd', 'cqto', 'cdq', 'cwtl', 'cltq', 'cdqe', 'cwde', 'cbtw', 'nop', 'endbr64', 'endbr32', 'hlt', 'test', 'cmp'])

/** Strip a trailing size suffix; returns { base, size }. */
function splitSize(mn) {
  if (NO_SUFFIX.has(mn)) return { base: mn, size: null }
  const m = mn.match(/^([a-z][a-z0-9]*?)([bwlq])$/i)
  if (m && m[1].length >= 2) return { base: m[1], size: m[2] }
  return { base: mn, size: null }
}

const COND = {
  e: '相等（ZF=1）', z: '结果为零（ZF=1）', ne: '不相等（ZF=0）', nz: '结果非零（ZF=0）',
  l: '有符号小于（SF≠OF）', le: '有符号小于等于（ZF=1 或 SF≠OF）',
  g: '有符号大于（ZF=0 且 SF=OF）', ge: '有符号大于等于（SF=OF）',
  b: '无符号小于（CF=1）', be: '无符号小于等于（CF=1 或 ZF=1）', c: '无符号小于（CF=1）',
  a: '无符号大于（CF=0 且 ZF=0）', ae: '无符号大于等于（CF=0）', nb: '无符号大于等于（CF=0）',
  s: '结果为负（SF=1）', ns: '结果非负（SF=0）', o: '有符号溢出（OF=1）', no: '无溢出（OF=0）',
  p: '低字节中 1 的个数为偶数（PF=1）', np: '低字节中 1 的个数为奇数（PF=0）',
}

/**
 * Explain one instruction.
 * @param {string} mnemonic lower-case mnemonic.
 * @param {Array} ops parsed operands (AT&T order).
 * @param {string} raw original line.
 * @param {{labelLine?:boolean, currentFn?:string}} ctx
 */
export function explainInstruction(mnemonic, ops, raw, ctx = {}) {
  const mn = mnemonic.toLowerCase()
  const notes = []
  let handled = true

  // Conditional jumps / setcc / cmovcc need the cc suffix.
  let m
  if ((m = mn.match(/^j([a-z]+)$/)) && m[1] in COND) {
    const tgt = ops[0] ? (ops[0].symbol || ops[0].text) : ''
    const isLoopBack = ctx.labelOrder && tgt && ctx.labelOrder.has(tgt) && ctx.labelOrder.get(tgt) < ctx.index
    notes.push(`条件跳转：若满足「${COND[m[1]]}」则转到 ${tgt}${isLoopBack ? '（向后跳 → 构成循环）' : '（向前跳 → 对应 if/else 或 && || 的短路分支）'}`)
    return notes.join('；')
  }
  if ((m = mn.match(/^set([a-z]+)$/)) && m[1] in COND) {
    notes.push(`按条件码设置目的操作数的低 8 位：满足「${COND[m[1]]}」时置 1，否则置 0（用于生成比较/逻辑表达式的结果 0 或 1）`)
    notes.push(`目的 ${ops[0]?.text} 只写 1 字节；通常随后用 movzbl 把 %al 零扩展成 32 位，使 %eax 得到干净的 0/1`)
    return notes.join('；')
  }
  if ((m = mn.match(/^cmov([a-z]+)$/)) && m[1] in COND) {
    notes.push(`条件传送：若满足「${COND[m[1]]}」则把源 ${ops[0]?.text} 送入目的 ${ops[1]?.text}，否则目的不变`)
    notes.push('编译器常用 cmov 代替分支，把 if-else 的赋值变成无分支代码（避免分支预测失败）')
    return notes.join('；')
  }

  // movz/movs conversions carry two width letters (movzbl = zero-extend byte → long).
  const conv = mn.match(/^mov([zs])([bwlq])([bwlq])$/)
  if (conv) {
    const W = { b: '字节', w: '16 位', l: '32 位', q: '64 位' }
    if (conv[1] === 'z') {
      notes.push(`零扩展传送（movz${conv[2]}${conv[3]}）：${describeOperand(ops[1], mn)} ← ${describeOperand(ops[0], mn)}，把 ${W[conv[2]]}数据扩展到 ${W[conv[3]]}，高位补 0`)
      notes.push('典型来源：unsigned char / unsigned short 提升为 int；或把 setcc 写下的 %al 变成干净的 0/1 的 %eax')
    } else {
      notes.push(`符号扩展传送（movs${conv[2]}${conv[3]}）：${describeOperand(ops[1], mn)} ← ${describeOperand(ops[0], mn)}，把 ${W[conv[2]]}数据扩展到 ${W[conv[3]]}，高位补符号位`)
      notes.push('典型来源：char / short 提升为 int；movslq %eax,%rcx 把 32 位的 int 下标符号扩展为 64 位地址偏移')
    }
    return notes.join('；')
  }

  const { base, size } = splitSize(mn)
  const sz = size ? SIZE_NAME[size] : ''
  const szr = size ? SIZE_REG[size] : ''
  const [src, dst] = ops

  const describeSrc = () => describeOperand(src, mn)
  const describeDst = () => describeOperand(dst, mn)

  switch (base) {
    // ---- data transfer ----
    case 'mov':
      if (src && src.kind === 'imm' && dst && dst.kind === 'reg') {
        if (src.value === 0 && ['eax', 'rax', 'edx', 'ecx', 'esi', 'edi'].includes(dst.reg)) {
          notes.push(`把 0 送入 ${dst.text}（${szr}）。常用于初始化变量/累加器`)
          if (dst.reg === 'eax' || dst.reg === 'rax') notes.push('调用 printf 这类可变参数函数前也会先置 %eax = 0，表示没有浮点参数')
        } else notes.push(`传送：${dst.text} ← ${src.text}（立即数 ${src.value}，${sz || '按目的操作数宽度'}）`)
      } else {
        notes.push(`传送（copy）：${describeDst()} ← ${describeSrc()}`)
      }
      if (size === 'l' && dst && dst.reg && REG_PARENT[dst.reg] !== dst.reg && REG_BITS[dst.reg] === 32) {
        // writing a 32-bit register zero-extends
      }
      if (size === 'l' && dst && dst.kind === 'reg' && REG_BITS[dst.reg] === 32 && ['eax', 'edx', 'ecx', 'esi', 'edi', 'ebx'].includes(dst.reg)) {
        notes.push('注意：向 32 位寄存器写入时，高 32 位自动清零（零扩展）')
      }
      break
    case 'movs': // movsbq/movswl/... handled below by full mnemonic
      handled = false
      break
    case 'movz': {
      const from = mn.includes('bl') ? '字节→32位零扩展' : mn.includes('bq') ? '字节→64位零扩展' : mn.includes('wl') ? '16位→32位零扩展' : mn.includes('wq') ? '16位→64位零扩展' : '零扩展'
      notes.push(`${from}（movz）：${describeDst()} ← ${describeSrc()}，高位补 0`)
      notes.push('典型来源：unsigned char / unsigned short 提升为 int，或把 setcc 写下的 %al 变成 0/1 的 %eax')
      break
    }
    case 'movsx':
    case 'movsl': {
      const from = mn.includes('bl') ? '字节→32位符号扩展' : mn.includes('bq') ? '字节→64位符号扩展' : mn.includes('wl') ? '16位→32位符号扩展' : mn.includes('wq') ? '16位→64位符号扩展' : '符号扩展'
      notes.push(`${from}（movs）：${describeDst()} ← ${describeSrc()}，高位补符号位`)
      notes.push('典型来源：char / short 提升为 int；movslq %eax,%rcx 把 32 位的 int 下标符号扩展为 64 位地址偏移')
      break
    }
    case 'movzb':
    case 'movzw':
      handled = false
      break
    case 'movsb':
    case 'movsw':
      handled = false
      break
    case 'lea': {
      if (src && src.kind === 'mem') {
        const addr = describeMem({ ...src, mnemonicFamily: 'lea' })
        notes.push(`取有效地址（Load Effective Address）：${dst && dst.kind === 'reg' ? dst.text : ''} ← ${addr}`)
        if (src.scale && src.scale > 1) notes.push('编译器常借 lea 做乘以 3/5/9 之类的乘加运算，而不是真的取指针')
        else if (!src.base && !src.index) notes.push('相当于把一个常数地址装入寄存器')
        else notes.push('常用来把「基址 + 偏移」算进寄存器（做加法），或取数组元素的地址；结果还可以继续当指针用')
      } else notes.push('取有效地址（Load Effective Address）：只把算出的地址送进目的寄存器，不访问内存')
      break
    }
    case 'push':
      notes.push(mn === 'pushl'
        ? `压栈（32 位）：%rsp ← %rsp − 4，然后 (%rsp) ← ${src ? src.text : ''}`
        : `压栈（64 位）：%rsp ← %rsp − 8，然后 (%rsp) ← ${src ? src.text : ''}${size && size !== 'q' ? `（${sz}）` : ''}`)
      if (src && src.kind === 'reg' && ['rbx', 'rbp', 'r12', 'r13', 'r14', 'r15'].includes(REG_PARENT[src.reg])) {
        notes.push(`保存被调用者保存寄存器 %${REG_PARENT[src.reg]}（函数返回前要用 pop 恢复）`)
      }
      break
    case 'pop': {
      const target = ops[0]
      notes.push(mn === 'popl'
        ? `出栈（32 位）：${target ? target.text : ''} ← (%rsp)，然后 %rsp ← %rsp + 4`
        : `出栈（64 位）：${target ? target.text : ''} ← (%rsp)，然后 %rsp ← %rsp + 8`)
      if (target && target.kind === 'reg' && ['rbx', 'rbp', 'r12', 'r13', 'r14', 'r15'].includes(REG_PARENT[target.reg])) {
        notes.push(`恢复被调用者保存寄存器 %${REG_PARENT[target.reg]} 的值（与函数开头的 push 配对）`)
      }
      break
    }
    case 'leave':
      notes.push('恢复栈帧：%rsp ← %rbp，然后弹出 %rbp（等价于 movq %rbp,%rsp; popq %rbp），函数返回前使用')
      break

    // ---- arithmetic ----
    case 'add':
      notes.push(`加法：${describeDst()} ← ${describeDst()} + ${describeSrc()}，并按结果设置条件码`)
      if (dst && dst.reg === 'rsp') notes.push('调整栈指针（释放/分配栈空间）')
      break
    case 'adc':
      notes.push(`带进位加法：${dst?.text} ← ${dst?.text} + ${src?.text} + CF`)
      break
    case 'sub':
      notes.push(`减法：${describeDst()} ← ${describeDst()} − ${describeSrc()}，并按结果设置条件码`)
      if (dst && dst.reg === 'rsp') notes.push('调整栈指针（分配栈空间）')
      break
    case 'sbb':
      notes.push(`带借位减法：${dst?.text} ← ${dst?.text} − ${src?.text} − CF`)
      break
    case 'inc':
      notes.push(`自增：${dst?.text} ← ${dst?.text} + 1（影响 ZF/SF/OF，但不影响 CF）`)
      notes.push('通常是循环变量 i++ / ++i')
      break
    case 'dec':
      notes.push(`自减：${dst?.text} ← ${dst?.text} − 1（不影响 CF）`)
      notes.push('通常是循环变量 i-- / --i')
      break
    case 'neg':
      notes.push(`取负（求补）：${dst?.text} ← 0 − ${dst?.text}，对应 C 的一元负号 -x`)
      break
    case 'imul': {
      if (ops.length === 1) notes.push(`有符号乘法（单操作数形式）：%rdx:%rax ← %rax × ${src?.text}`)
      else if (ops.length === 2) notes.push(`有符号乘法：${dst?.text} ← ${dst?.text} × ${src?.text}（只保留低位结果）`)
      else notes.push(`有符号三操作数乘法（AT&T：imul 立即数, 源, 目的）：${ops[2]?.text} ← ${ops[1]?.text} × ${ops[0]?.text}（只保留低位结果）`)
      notes.push('对应 C 的 * 运算；只保留低 32/64 位时与无符号乘法的低半部分相同')
      break
    }
    case 'mul':
      notes.push(`无符号乘法：%rdx:%rax ← %rax × ${src?.text}`)
      break
    case 'imulq':
      notes.push('有符号乘法（64 位）')
      break
    case 'idiv':
      notes.push(`有符号除法：先把 %edx:%eax（或 %rdx:%rax）中 64/128 位被除数的符号扩展到整个双倍宽度，再除以 ${src?.text}`)
      notes.push('运算后：商在 %eax（%rax），余数在 %edx（%rdx）；C 的 x / y 取商，x % y 取余数')
      break
    case 'div':
      notes.push(`无符号除法：%edx:%eax ÷ ${src?.text}，商在 %eax，余数在 %edx（对应 unsigned 的 / 和 %）`)
      break
    case 'cltd':
    case 'cdq':
      notes.push('把 %eax 的符号位复制到 %edx 的每一位（%edx:%eax 成为 64 位被除数），为 idivl 做准备')
      notes.push('对应 C 中 int 除法/取余前的被除数符号扩展')
      break
    case 'cqto':
      notes.push('把 %rax 的符号位复制到 %rdx 的每一位（%rdx:%rax 成为 128 位被除数），为 idivq 做准备')
      break
    case 'cltq':
    case 'cdqe':
      notes.push('把 %eax 符号扩展成 %rax（64 位）：%rax ← (long)%eax')
      notes.push('对应 C 中 int → long 的隐式类型转换，常用于把 int 下标变成 64 位地址偏移')
      break
    case 'cwtl':
    case 'cwde':
      notes.push('把 %ax 符号扩展成 %eax（%eax ← (int)%ax）')
      break
    case 'cbtw':
      notes.push('把 %al 符号扩展成 %ax')
      break
    case 'cmp':
      notes.push(`比较：按 ${describeSrc()} 与 ${describeDst()} 的差（${dst?.text} − ${src?.text}）设置条件码，但不保存结果`)
      notes.push('AT&T 顺序是「cmp 源, 目的」：实际计算的是 目的 − 源。例如 cmpl %esi,%edi 计算 %edi − %esi，所以随后的 jl 表示 %edi < %esi')
      break
    case 'test':
      notes.push(`按位测试：计算 ${describeSrc()} & ${describeDst()}（只置条件码，不保存结果）`)
      if (src && dst && src.text === dst.text) notes.push(`testl ${src.text},${dst.text} 即判断 ${dst.text} 与 0 的关系：相等则 ZF=1，小于 0 则 SF=1 —— 对应 C 中 x == 0、x < 0、x != 0 的判断`)
      else if (src && src.kind === 'imm' && src.value > 0 && (src.value & (src.value - 1)) === 0) notes.push(`立即数 ${src.value} 是 2 的幂，用于检测某一位是否为 1，例如 testb $1,%al 取最低位（x & 1）`)
      else notes.push('常用于 if (x) / x & 掩码 / 判断某一位')
      break
    case 'and':
      notes.push(`按位与：${describeDst()} ← ${describeDst()} & ${describeSrc()}`)
      if (src && src.kind === 'imm') notes.push(`对应 C 的 & 运算或「保留某些位、其余清零」的掩码操作`)
      break
    case 'or':
      notes.push(`按位或：${describeDst()} ← ${describeDst()} | ${describeSrc()}（对应 C 的 |）`)
      break
    case 'xor':
      if (src && dst && src.kind === 'reg' && dst.kind === 'reg' && src.reg === dst.reg) {
        notes.push(`异或自身：${dst.text} ← 0，是「把寄存器清零」的惯用法（指令更短；注意 xor 会写标志位：CF=OF=0，SF/ZF/PF 按结果，而 mov $0 不改标志位）`)
      } else notes.push(`按位异或：${describeDst()} ← ${describeDst()} ^ ${describeSrc()}（对应 C 的 ^）`)
      break
    case 'not':
      notes.push(`按位取反：${dst?.text} ← ~${dst?.text}（对应 C 的 ~）`)
      break
    case 'sal':
    case 'shl':
      notes.push(`算术左移 / 逻辑左移：${describeDst()} ← ${describeDst()} << ${describeSrc()}（低位补 0，对应 C 的 <<）`)
      if (src && src.kind === 'imm') notes.push(`左移 ${src.value} 位相当于乘以 ${2 ** src.value}`)
      break
    case 'sar':
      notes.push(`算术右移：${describeDst()} ← ${describeDst()} >> ${describeSrc()}，高位补符号位（对应有符号数的 >>）`)
      if (src && src.kind === 'imm') notes.push(`右移 ${src.value} 位相当于除以 ${2 ** src.value}（向下取整）`)
      break
    case 'shr':
      notes.push(`逻辑右移：${describeDst()} ← ${describeDst()} >> ${describeSrc()}，高位补 0（对应 unsigned 的 >>）`)
      break
    case 'rol':
    case 'ror':
      notes.push(`循环移位：${dst?.text} 循环${base === 'rol' ? '左' : '右'}移 ${src?.text} 位`)
      break
    case 'imulb':
      handled = false
      break

    // ---- control flow ----
    case 'jmp':
      if (src && src.indirect) notes.push(`间接跳转：跳转到 ${src.text} 中的地址（switch 跳转表 / 函数指针）`)
      else notes.push(`无条件跳转：转到标号 ${src?.symbol || src?.text}${ctx.labelOrder && ctx.labelOrder.get(src?.symbol) < ctx.index ? '（向后跳）' : ''}`)
      break
    case 'call':
      if (src && src.indirect) notes.push(`间接调用：调用 ${src.text} 指向的函数（函数指针）`)
      else notes.push(`调用过程 ${src?.symbol || src?.text}：把返回地址（下一条指令的地址）压栈，然后跳转；被调过程通过 %rax 返回结果`)
      notes.push('若被调函数使用 rbx、rbp、r12–r15，由被调者负责保存与恢复')
      break
    case 'ret':
      notes.push('从过程返回：从栈顶弹出返回地址送入 %rip（%rsp ← %rsp + 8）；返回值已放在 %rax/%eax 中')
      break
    case 'nop':
      notes.push('空操作（通常用于对齐）')
      break
    case 'endbr':
      notes.push('控制流完整性标记（可忽略）')
      break
    default:
      handled = false
  }

  if (!handled) {
    // Fallback: describe by recognizable family
    if (mn.startsWith('movz')) notes.push(`零扩展传送：${describeDst()} ← ${describeSrc()}，高位补 0`)
    else if (mn.startsWith('movs')) notes.push(`符号扩展传送：${describeDst()} ← ${describeSrc()}，高位补符号位`)
    else if (mn.startsWith('mov')) notes.push(`传送：${describeDst()} ← ${describeSrc()}`)
    else if (mn.startsWith('j')) notes.push(`跳转到 ${src?.symbol || src?.text}`)
    else if (mn.startsWith('set')) notes.push(`按条件码把 ${dst?.text} 置 0 或 1`)
    else if (mn.startsWith('cmov')) notes.push(`按条件码选择：${dst?.text} ← ${src?.text}`)
    else notes.push(`指令 ${mn.toUpperCase()}：${ops.map((o) => o.text).join(', ')}（请参照课本第 3 章指令表）`)
  }
  return notes.join('；')
}

function describeOperand(op, mn) {
  if (!op) return ''
  if (op.kind === 'imm') return `立即数 ${op.value !== undefined ? op.value : op.text.replace('$', '')}`
  if (op.kind === 'reg') {
    const role = regRole(op.reg)
    return `寄存器 ${op.text}${role ? `（${role}）` : ''}`
  }
  if (op.kind === 'mem') return `${describeMem({ ...op, mnemonicFamily: mn })}`
  if (op.kind === 'label') return `符号/标号 ${op.symbol}`
  return op.text
}

// ---------------------------------------------------------------------------
// Listing parser
// ---------------------------------------------------------------------------

const DIRECTIVES = {
  '.text': '进入代码段 .text（存放指令）',
  '.data': '进入已初始化数据段 .data（存放全局变量/静态变量）',
  '.bss': '进入未初始化数据段 .bss（默认清零）',
  '.rodata': '进入只读数据段 .rodata（常量、字符串字面量）',
  '.globl': '声明符号为全局符号（其他文件可见），如 .globl foo 导出函数 foo',
  '.global': '声明符号为全局符号（其他文件可见）',
  '.type': '声明符号类型（@function 表示函数）',
  '.size': '声明符号大小',
  '.long': '定义 4 字节（32 位）数据',
  '.quad': '定义 8 字节（64 位）数据',
  '.word': '定义 2 字节（16 位）数据',
  '.byte': '定义 1 字节数据',
  '.string': '定义以 \\0 结尾的字符串',
  '.ascii': '定义字符串（不以 \\0 结尾）',
  '.asciz': '定义以 \\0 结尾的字符串',
  '.zero': '预留指定数量的零字节（未初始化空间）',
  '.space': '预留指定数量的字节',
  '.align': '按指定字节数对齐下一条数据的地址',
  '.section': '切换段；例如 .section .rodata 进入只读数据段',
  '.comm': '定义公共（未初始化）全局变量',
  '.local': '声明为局部符号',
  '.set': '定义符号的值',
  '.equ': '定义符号常量',
}

/** Remove comments and split operands on top-level commas. */
function splitOperands(str) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of str) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

function stripComment(line) {
  // '#' starts a comment unless inside a string literal
  let inStr = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"' && line[i - 1] !== '\\') inStr = !inStr
    if (c === '#' && !inStr) return { code: line.slice(0, i), comment: line.slice(i + 1).trim() }
  }
  return { code: line, comment: '' }
}

/**
 * Explain a whole listing.
 * @param {string} asm
 * @param {{source?:string, sourceMap?:Array<{line:number|null, insn:string}>}} [opts]
 */
export function explainListing(asm, opts = {}) {
  const raw = String(asm ?? '').replace(/\r\n?/g, '\n')
  const srcLines = typeof opts.source === 'string' ? opts.source.split(/\r?\n/) : null
  const lines = []
  const fns = []
  let currentFn = null
  const registersUsed = new Map()
  const regSpelling = new Map()
  const calls = []
  let insnCount = 0
  let labelCounter = 0

  // 变量 ↔ 寄存器 对照（优先用 gcc -fverbose-asm 给出的准确变量名）
  const varMap = inferVarMap(raw, { source: opts.source, varNames: opts.varNames })

  // First pass: collect label order for forward/backward-jump hints.
  const labelOrder = new Map()
  let idx = 0
  for (const line of raw.split('\n')) {
    const t = line.trim()
    const lm = t.match(/^([A-Za-z_.$][\w.$]*):$/)
    if (lm) labelOrder.set(lm[1], idx)
    if (t && !t.startsWith('.') && !t.startsWith('#') && !t.endsWith(':')) idx++
  }

  let i = 0
  for (const line of raw.split('\n')) {
    const { code } = stripComment(line)
    const text = code.trim()
    if (text === '') { lines.push({ kind: 'blank', text: line, note: '' }); i++; continue }

    // Label
    let m = text.match(/^([A-Za-z_.$][\w.$]*):$/)
    if (m) {
      const name = m[1]
      if (name.startsWith('.L')) {
        const target = labelOrder.get(name)
        lines.push({ kind: 'label', text, note: `局部标号 ${name}：编译器生成的跳转目标${target !== undefined ? `（第 ${target + 1} 条指令处）` : ''}，对应 C 中的循环入口、分支合并点或跳转表目标` })
      } else {
        currentFn = { name, start: lines.length, instructions: 0 }
        fns.push(currentFn)
        lines.push({ kind: 'label', text, note: `函数 ${name} 的入口。过程调用时，第 1~6 个整型参数依次放在 %rdi、%rsi、%rdx、%rcx、%r8、%r9，返回值放在 %rax` })
      }
      i++
      continue
    }

    // Directive
    if (text.startsWith('.')) {
      const dm = text.match(/^(\.[A-Za-z_][\w.]*)\s*(.*)$/)
      const dir = dm ? dm[1].toLowerCase() : text
      let note = DIRECTIVES[dir]
      if (!note) {
        if (dir.startsWith('.cfi')) note = 'CFI 伪指令：供调试/异常展开使用，不影响程序逻辑（复习时可忽略）'
        else if (dir.startsWith('.file')) note = '源文件名伪指令（可忽略）'
        else if (dir === '.ident') note = '编译器版本标识（可忽略）'
        else note = '汇编伪指令：指导汇编器工作，不生成机器指令（可忽略）'
      } else if (dir === '.section') {
        note = `切换段：${dm[2] || '.text'}（见课本「可重定位目标文件」一节中各段的含义）`
      } else if (dir === '.globl' || dir === '.global') {
        note = `声明 ${dm[2]} 为全局符号，链接时其他模块可以引用它`
      }
      lines.push({ kind: 'directive', text, note })
      i++
      continue
    }

    // Instruction
    const im = text.match(/^([A-Za-z][\w.]*)\s*(.*)$/)
    if (im) {
      const mnemonic = im[1].toLowerCase()
      const opsRaw = splitOperands(im[2])
      const ops = opsRaw.map((o) => parseOperand(o))
      let note = explainInstruction(mnemonic, ops, text, { labelOrder, index: insnCount, currentFn })
      // 在这条指令的讲解末尾补一句「寄存器 ↔ 变量」，方便学生对照 C 代码看
      const perOp = Array.isArray(opts.varSeq) ? opts.varSeq[insnCount] : null
      const regHint = registerVarHint(ops, opsRaw, varMap, perOp)
      if (regHint) note = note ? `${note} ${regHint}` : regHint
      // attach C source line if the source map gives one
      let cLine = null
      if (opts.sourceMap) {
        const key = text.replace(/\s+/g, ' ')
        const hit = opts.sourceMap.find((e) => e.insn === key)
        if (hit && hit.line) cLine = hit.line
      }
      for (const op of ops) {
        if (op.kind === 'reg' && REG_PARENT[op.reg]) {
          bump(registersUsed, REG_PARENT[op.reg])
          if (!regSpelling.has(REG_PARENT[op.reg])) regSpelling.set(REG_PARENT[op.reg], op.reg)
        }
        if (op.kind === 'mem') {
          if (op.base && REG_PARENT[op.base]) {
            bump(registersUsed, REG_PARENT[op.base])
            if (!regSpelling.has(REG_PARENT[op.base])) regSpelling.set(REG_PARENT[op.base], op.base)
          }
          if (op.index && REG_PARENT[op.index]) {
            bump(registersUsed, REG_PARENT[op.index])
            if (!regSpelling.has(REG_PARENT[op.index])) regSpelling.set(REG_PARENT[op.index], op.index)
          }
        }
      }
      if (mnemonic === 'call' && ops[0] && ops[0].symbol) calls.push(ops[0].symbol)
      insnCount++
      if (currentFn) currentFn.instructions++
      const rec = { kind: 'insn', text, note, mnemonic }
      if (cLine && srcLines && srcLines[cLine - 1] !== undefined) {
        rec.cLine = cLine
        rec.cSource = srcLines[cLine - 1].trim()
      }
      lines.push(rec)
      i++
      continue
    }

    lines.push({ kind: 'other', text, note: '' })
    i++
  }

  // Summary
  const fnNames = fns.map((f) => f.name)
  const regs = [...registersUsed.entries()].sort((a, b) => b[1] - a[1]).map(([r]) => r)
  const calleeSaved = regs.filter((r) => ['rbx', 'r12', 'r13', 'r14', 'r15'].includes(r))
  const summaryParts = []
  summaryParts.push(`共 ${insnCount} 条机器指令${fnNames.length ? `，${fnNames.length} 个函数：${fnNames.join('、')}` : ''}。`)
  if (calls.length) summaryParts.push(`调用了 ${[...new Set(calls)].join('、')}。`)
  if (calleeSaved.length) summaryParts.push(`用到了被调用者保存寄存器 ${calleeSaved.map((r) => '%' + r).join('、')}，所以在函数开头 push、返回前 pop 以保护调用者的值。`)
  if (regs.includes('rbp')) summaryParts.push('用 %rbp 作帧指针：函数开头 pushq %rbp; movq %rsp, %rbp，返回前 popq %rbp（局部变量用 -4(%rbp)、-8(%rbp) 这类形式访问）。')
  if (regs.includes('rdi') || regs.includes('rsi')) summaryParts.push('参数按 System V AMD64 约定传参：%rdi,%rsi,%rdx,%rcx,%r8,%r9（32 位整型用 %edi,%esi,%edx,%ecx,%r8d,%r9d），返回值在 %eax/%rax。')
  if (/\bsubq\s+\$/.test(raw) || /\baddq\s+\$/.test(raw)) summaryParts.push('出现 subq/addq %rsp：这是栈帧的分配与释放（编译器 −Og 下通常只在需要保存寄存器或取局部变量地址时才调整栈）。')

  // 变量 ↔ 寄存器 对照表（按出现顺序，只列真实用到的寄存器）
  const vars = []
  for (const [p, v] of varMap) {
    if (!registersUsed.has(p)) continue
    const spelling = regSpelling.get(p) || p
    vars.push({ reg: p, name: v, sample: spelling })
  }
  if (vars.length) {
    summaryParts.push('变量 ↔ 寄存器对照：' + vars.map((x) => `${varLabel(x.name)} ↔ %${x.sample}`).join('，') + '。')
  }

  const summary = summaryParts.join('')

  // ---------------------------------------------------------------------
  // 考点提示（期末高频易错点）：只在汇编里真的出现对应指令时才提示。
  // ---------------------------------------------------------------------
  const mnSet = new Set()
  for (const l of lines) if (l.kind === 'insn' && l.mnemonic) mnSet.add(l.mnemonic)
  const has = (re) => [...mnSet].some((m) => re.test(m))
  const pitfalls = []
  if (has(/^cmp/)) pitfalls.push('cmp 只改标志位、不改操作数；AT&T 的 `cmp 源, 目的` 算的是「目的 − 源」，jcc 的判断方向不要写反。')
  if (has(/^test/)) pitfalls.push('test 是「按位与」，只改标志位、不改操作数；test %eax,%eax 用来判断 eax 与 0 的关系（ZF/SF）。')
  if (has(/^(inc|dec)/)) pitfalls.push('inc/dec 改 SF、ZF、OF，但**不改 CF**；所以 adc/sbb 之后紧跟 inc 时 CF 仍然是旧的。（cmp/sub 会把 CF 一起改掉。）')
  if (has(/^(adc|sbb)/)) pitfalls.push('adc：目的 ← 目的 + 源 + CF；sbb：目的 ← 目的 − 源 − CF。可用于多字长加减（把 CF 传下去）。')
  if (has(/^cmov/)) pitfalls.push('cmovcc 只「读」标志位、不改标志位；它用的条件码来自最近一条会改标志的指令（cmp/test/add…）。cmov 用在三目运算/无分支 if-else。')
  if (has(/^lea/)) pitfalls.push('lea 是算「有效地址」，不访问内存：leal (%eax,%eax,2),%ecx 得到 %ecx = %eax*3；lea 不改标志位。')
  if (has(/^mov[sz]/)) pitfalls.push('movz 是零扩展（高位补 0，对应 unsigned char/short → int）；movs 是符号扩展（高位补符号位，对应 char/short → int）。')
  if (has(/^xchg/)) pitfalls.push('xchg 不能「内存—内存」直接交换，至少一个操作数要在寄存器里。')
  if (has(/^(sal|shl|sar|shr)/)) pitfalls.push('sal/shl 左移、sar 算术右移（高位补符号位，用于有符号）、shr 逻辑右移（高位补 0，用于 unsigned）；移位量 >1 时要用 %cl。')
  if (has(/^(idiv|div)/)) pitfalls.push('idiv 前要先 cltd/cqto（把 %eax 的符号位填进 %edx）；商在 %eax、余数在 %edx。')
  if (has(/^(j[a-z]+)$/) && !has(/^jmp/)) pitfalls.push('有符号比较用 jl/jle/jg/jge（看 SF、OF）；无符号比较用 jb/jbe/ja/jae（看 CF）；相等/不等用 je/jne（看 ZF）。')

  return {
    summary,
    pitfalls,
    vars,
    functions: fns.map((f) => ({ name: f.name, instructions: f.instructions })),
    registers: regs,
    calls: [...new Set(calls)],
    instructionCount: insnCount,
    lines,
  }
}

function bump(map, key) {
  map.set(key, (map.get(key) || 0) + 1)
}

/** Explain only: for `action=explain`. */
export function explainOnly(asm) {
  const e = explainListing(asm)
  return { ok: true, summary: e.summary, pitfalls: e.pitfalls, vars: e.vars, lines: e.lines }
}
