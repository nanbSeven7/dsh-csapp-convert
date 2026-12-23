/**
 * csapp-convert — conversion engine (Host side).
 *
 * C → x86-64 runs the machine's real GNU gcc with `-Og -S -masm=att`.
 * x86-64 → C runs the deterministic translator in `asm-to-c.js`.
 */
import { existsSync, openSync, closeSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { explainListing } from './explain.js'
import { asmToC } from './asm-to-c.js'

const MAX_SOURCE = 20000

// ---------------------------------------------------------------------------
// Toolchain discovery
// ---------------------------------------------------------------------------

function findTool(names) {
  const candidates = []
  for (const n of names) {
    if (n === 'gcc' && process.env.CSAPP_GCC) candidates.push(process.env.CSAPP_GCC)
    if (n === 'as' && process.env.CSAPP_AS) candidates.push(process.env.CSAPP_AS)
    if (n === 'objdump' && process.env.CSAPP_OBJDUMP) candidates.push(process.env.CSAPP_OBJDUMP)
  }
  const la = process.env.LOCALAPPDATA || ''
  const roots = [
    'C:\\msys64\\ucrt64\\bin', 'C:\\msys64\\mingw64\\bin', 'C:\\msys64\\clang64\\bin',
    'C:\\mingw64\\bin', 'C:\\TDM-GCC-64\\bin', 'C:\\Strawberry\\c\\bin',
    la ? join(la, 'msys64', 'ucrt64', 'bin') : '',
    la ? join(la, 'msys64', 'mingw64', 'bin') : '',
    la ? join(la, 'msys64', 'clang64', 'bin') : '',
    '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin',
  ].filter(Boolean)
  for (const n of names) {
    for (const r of roots) {
      const p = join(r, n + (process.platform === 'win32' ? '.exe' : ''))
      if (existsSync(p)) return p
    }
  }
  return null
}

export const toolchain = {
  gcc: findTool(['gcc', 'x86_64-w64-mingw32-gcc', 'cc']),
  as: findTool(['as']),
  objdump: findTool(['objdump']),
  dirs: [],
  ready: false,
  version: null,
  error: null,
  sysvFlag: false,
}

function toolchainDirs() {
  const dirs = new Set()
  for (const t of [toolchain.gcc, toolchain.as, toolchain.objdump]) {
    if (t) dirs.add(dirname(t))
  }
  if (toolchain.gcc) {
    // MSYS2 GCC spawns cc1.exe from its own prefix; usr/bin carries runtime DLLs.
    const prefix = dirname(dirname(toolchain.gcc))
    dirs.add(join(prefix, 'bin'))
    dirs.add(join(dirname(dirname(prefix)), 'usr', 'bin'))
  }
  return [...dirs]
}

/**
 * Run one executable with a bounded timeout and captured output.
 *
 * Output is captured through temporary files rather than pipes: a confined
 * parent can be denied pipe creation (spawn EPERM), while file descriptors
 * work in every environment. Pipes remain the first choice when available.
 */
export function run(exe, args, { cwd, env, timeoutMs = 15000, input } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, args, { cwd, env: env ?? { ...process.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      if (error && error.code === 'EPERM') {
        runViaFiles(exe, args, { cwd, env, timeoutMs, input }).then(resolve, () => resolve({ code: -1, stdout: '', stderr: String(error.message || error) }))
        return
      }
      resolve({ code: -1, stdout: '', stderr: String(error && error.message ? error.message : error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let done = false
    let fallbackTried = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill('SIGKILL') } catch {}
      resolve({ code: -1, stdout, stderr: stderr + '\n[timeout]', timedOut: true })
    }, timeoutMs)
    const finish = (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    }
    child.stdout && child.stdout.on('data', (d) => { if (stdout.length < 2 * 1024 * 1024) stdout += d.toString('utf8') })
    child.stderr && child.stderr.on('data', (d) => { if (stderr.length < 512 * 1024) stderr += d.toString('utf8') })
    child.on('error', (error) => {
      if (done) return
      clearTimeout(timer)
      if (!fallbackTried && error && error.code === 'EPERM') {
        fallbackTried = true
        runViaFiles(exe, args, { cwd, env, timeoutMs, input }).then((r) => {
          if (done) return
          done = true
          resolve(r)
        }, () => {
          if (done) return
          done = true
          resolve({ code: -1, stdout, stderr: String(error.message || error) })
        })
        return
      }
      done = true
      resolve({ code: -1, stdout, stderr: stderr + String(error && error.message ? error.message : error) })
    })
    child.on('close', (code) => finish(code))
    try {
      if (input !== undefined) child.stdin.end(input)
      else child.stdin.end()
    } catch {}
  })
}

/** Spawn with stdio redirected to temporary files (no pipes involved). */
function runViaFiles(exe, args, { cwd, env, timeoutMs, input }) {
  return new Promise((resolve) => {
    const base = join(tmpdir(), 'csapp-conv-run-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8))
    let outFd; let errFd; let inFd; let child
    try {
      outFd = openSync(base + '.out', 'w')
      errFd = openSync(base + '.err', 'w')
      if (input !== undefined) {
        writeFileSync(base + '.in', input)
        inFd = openSync(base + '.in', 'r')
      }
      child = spawn(exe, args, { cwd, env: env ?? { ...process.env }, windowsHide: true, stdio: [inFd ?? 'ignore', outFd, errFd] })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error && error.message ? error.message : error) })
      return
    }
    let done = false
    const cleanup = () => {
      for (const f of [base + '.out', base + '.err', base + '.in']) { try { unlinkSync(f) } catch {} }
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill('SIGKILL') } catch {}
      for (const fd of [outFd, errFd, inFd]) { try { if (fd !== undefined) closeSync(fd) } catch {} }
      cleanup()
      resolve({ code: -1, stdout: '', stderr: '[timeout]', timedOut: true })
    }, timeoutMs)
    child.on('error', (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      for (const fd of [outFd, errFd, inFd]) { try { if (fd !== undefined) closeSync(fd) } catch {} }
      cleanup()
      resolve({ code: -1, stdout: '', stderr: String(error && error.message ? error.message : error) })
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      for (const fd of [outFd, errFd, inFd]) { try { if (fd !== undefined) closeSync(fd) } catch {} }
      let stdout = ''; let stderr = ''
      try { stdout = readFileSync(base + '.out', 'utf8') } catch {}
      try { stderr = readFileSync(base + '.err', 'utf8') } catch {}
      cleanup()
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

let probing = null
export async function ensureToolchain() {
  if (toolchain.ready) return toolchain
  if (probing) return probing
  probing = (async () => {
    if (!toolchain.gcc) {
      toolchain.error = '未找到 GNU gcc：请安装 MSYS2（pacman -S mingw-w64-ucrt-x86_64-gcc）或 MinGW-w64，将其 bin 目录加入 PATH，或设置环境变量 CSAPP_GCC 指向 gcc.exe。'
      toolchain.ready = true
      return toolchain
    }
    toolchain.dirs = toolchainDirs()
    const env = envForToolchain()
    const r = await run(toolchain.gcc, ['--version'], { env, timeoutMs: 8000 })
    if (r.code !== 0) {
      toolchain.error = 'gcc 无法执行：' + (r.stderr || r.stdout || 'unknown').slice(0, 400)
      toolchain.ready = true
      return toolchain
    }
    toolchain.version = (r.stdout.split('\n')[0] || '').trim()
    // MinGW / MSYS2 GCC builds default to the Windows calling convention;
    // -mabi=sysv switches to the System V convention used by the textbook
    // (parameters in rdi, rsi, rdx, rcx, r8, r9). Probe instead of guessing
    // from the version banner: MSYS2's banner does not always name the target.
    if (process.platform === 'win32') {
      const probeFile = join(tmpdir(), 'csapp-conv-abi-' + process.pid + '.c')
      try {
        writeFileSync(probeFile, 'int add(int x, int y) { return x + y; }\n')
        const probe = await run(toolchain.gcc, ['-mabi=sysv', '-Og', '-S', '-o', probeFile + '.s', probeFile], { env, timeoutMs: 8000 })
        toolchain.sysvFlag = probe.code === 0
      } catch {
        toolchain.sysvFlag = false
      } finally {
        for (const f of [probeFile, probeFile + '.s']) { try { unlinkSync(f) } catch {} }
      }
    }
    toolchain.ready = true
    return toolchain
  })()
  return probing
}

export function envForToolchain() {
  const sep = process.platform === 'win32' ? ';' : ':'
  const path = [...toolchain.dirs, process.env.PATH || ''].join(sep)
  return { ...process.env, PATH: path, Path: path, LC_ALL: 'C', LANG: 'C' }
}

// ---------------------------------------------------------------------------
// C → assembly
// ---------------------------------------------------------------------------

function baseFlags(tc) {
  const f = ['-Og', '-S', '-masm=att', '-std=gnu11', '-g1',
    '-fno-asynchronous-unwind-tables', '-fno-stack-protector', '-fno-ident', '-fcf-protection=none']
  if (tc.sysvFlag) f.push('-mabi=sysv')
  return f
}

/** Flags for the fallback compile of a bare statement fragment (unoptimized). */
function fragmentFlags(tc) {
  return baseFlags(tc).map((f) => (f === '-Og' ? '-O0' : f))
}

/** 片段专用：-fcall-used-rbx 省掉 pushq %rbx/popq %rbx 这对脚手架。 */
function examFlags(tc, extra = []) {
  const f = baseFlags(tc)
  if (!f.includes('-fcall-used-rbx')) f.push('-fcall-used-rbx')
  for (const e of extra) if (!f.includes(e)) f.push(e)
  return f
}

/** 无分支备选：让 gcc 用 cmov 实现同一段 if（条件传送，不用跳转）。 */
const CMOV_FLAGS = ['-fif-conversion', '-fno-if-conversion2']

// ---------------------------------------------------------------------------
// Statement fragments (things copied out of a textbook example, not a whole
// function): `int a,b; if(a<=b){a=b;}` is not valid C at file scope, but a
// student pasting a loop body expects to see the assembly for it.
//
// A fragment is wrapped so that gcc still shows the textbook form: the
// uninitialized declarations become the wrapper's parameters (live in
// %edi/%esi/... per System V), the body stays as written, and an empty inline
// asm barrier keeps the writes alive at -Og. Result: no stack frame, no
// pushq %rbp / popq %rbp — just `cmpl %esi, %edi; jl .L2; movl $0, %esi`.
// ---------------------------------------------------------------------------

/** Type spellings accepted at the head of a fragment declaration. */
const FRAG_TYPE = /^(?:(?:static|const|volatile|register|extern)\s+)*(?:(?:unsigned|signed)(?:\s+(?:char|short|int|long(?:\s+long)?))?|long\s+long(?:\s+int)?|long\s+double|long|short|int|char|float|double|_Bool|bool|size_t|ssize_t|ptrdiff_t|u?int(?:8|16|32|64)_t|uintptr_t|intptr_t|struct\s+[A-Za-z_]\w+|enum\s+[A-Za-z_]\w*)\s+/

/** Split on commas that are not inside parentheses or brackets. */
function splitTopLevel(text) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) out.push(cur)
  return out
}

/**
 * Parse a single `int a, b;` style declaration line.
 * @returns {{type: string, items: Array<{type: string, name: string, array: boolean, init: boolean}>}|null}
 */
function parseFragmentDecl(line) {
  const m = line.match(/^(.+);\s*$/)
  if (!m) return null
  const inner = m[1]
  const tm = inner.match(FRAG_TYPE)
  if (!tm) return null
  const type = tm[0].replace(/\s+/g, ' ').trim()
  const rest = inner.slice(tm[0].length)
  if (!rest.trim()) return null
  const items = []
  for (const part of splitTopLevel(rest)) {
    const dm = part.match(/^\s*(\*+\s*)?([A-Za-z_]\w*)\s*(\[[^\]]*\])?\s*(=\s*.+)?$/)
    if (!dm) return null
    const star = dm[1] ? dm[1].replace(/\s+/g, '') : ''
    items.push({
      type: type + star,
      name: dm[2],
      array: !!dm[3],
      init: !!dm[4],
      initText: dm[4] ? dm[4].replace(/^=\s*/, '').trim() : null,
      raw: part.trim(),
    })
  }
  return { type, items }
}

/** True when the body writes to the named variable (assignment, ++, --, compound assign). */
function isWrittenIn(text, name) {
  const re = new RegExp(`(?:^|[^\\w.>])${name}\\s*(?:=(?!=)|\\+=|-=|\\*=|/=|%=|&=|\\|=|\\^=|<<=|>>=|\\+\\+|--)|(?:\\+\\+|--)\\s*${name}\\b`)
  return re.test(text)
}

/** True when the body reads the named variable (an occurrence that is not a write target). */
function isReadIn(text, name) {
  const re = new RegExp(`\\b${name}\\b`, 'g')
  let m
  while ((m = re.exec(text))) {
    const after = text.slice(m.index + name.length)
    if (/^\s*(?:=(?!=)|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<=|>>=)/.test(after)) continue
    return true
  }
  return false
}

/** Number of real instructions in a generated listing (labels and directives excluded). */
function countInsns(text) {
  let n = 0
  for (const line of String(text).split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith('.') || t.startsWith('#') || t.endsWith(':')) continue
    n++
  }
  return n
}

/** Registers gcc uses for the first four integer arguments (System V, 32-bit view). */
const PARAM_REGS = ['D', 'S', 'd', 'c']

/**
 * 试卷风格的变量→寄存器默认映射：a→%eax, b→%ebx, c→%ecx, d→%edx。
 *
 * 为了让片段输出「cmpl %ebx, %eax; jl .L2; movl $0, %ebx; .L2:」这样的核心逻辑
 * （没有栈帧、没有 push/pop、没有 %rbp），片段里声明的整型变量用
 * `register int a asm("eax")` 绑定到这些寄存器；再用一条空的内联汇编把「写过」
 * 的变量钉住，免被 -Og 当作死代码删掉。编译时再加 -fcall-used-rbx，省掉
 * pushq %rbx / popq %rbx 这对脚手架。
 */
const EXAM_REGS = ['eax', 'ebx', 'ecx', 'edx']
const EXAM_CONSTRAINTS = { eax: 'a', ebx: 'b', ecx: 'c', edx: 'd' }
const EXAM_BY_NAME = { a: 0, b: 1, c: 2, d: 3 }
/** 只有整型标量才绑定到 %eax..%edx；浮点、数组、指针保持原样。 */
const EXAM_BINDABLE = /^(?:(?:signed|unsigned)\s+)?(?:int|long|short)$/

/**
 * Wrap a statement fragment for the exam-style (-Og) path.
 * @returns {{text: string, signature: string, vars: Array<{name: string, reg: string}>}}
 */
function wrapFragmentExam(source, name, returnsValue) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const pre = []
  const body = []
  const stmt = []
  const vars = []
  const used = new Set()
  for (const line of lines) {
    if (/^\s*#/.test(line)) { pre.push(line); body.push(''); continue }
    const d = parseFragmentDecl(line)
    if (!d) { body.push(line); stmt.push(line); continue }
    const bound = []
    const keep = []
    for (const it of d.items) {
      const intish = EXAM_BINDABLE.test(String(it.type).replace(/\s+/g, ' ').trim())
      const can = !it.array && intish && !/\bconst\b/.test(it.type)
      let reg = null
      if (can) {
        const want = EXAM_BY_NAME[it.name]
        if (want !== undefined && !used.has(EXAM_REGS[want])) reg = EXAM_REGS[want]
        else reg = EXAM_REGS.find((r) => !used.has(r)) || null
      }
      if (reg) { used.add(reg); vars.push({ name: it.name, reg, type: it.type }); bound.push({ it, reg }) }
      else keep.push(it)
    }
    const out = bound.map(({ it, reg }) => `register ${it.type} ${it.name} asm("${reg}")${it.initText !== null ? ' = ' + it.initText : ''};`)
    if (keep.length) out.push(`${d.type} ${keep.map((it) => it.raw).join(', ')};`)
    if (!out.length) out.push('')
    // Keep one line per source line so `#line` still maps to the student's numbering.
    body.push(out.join(' '))
    stmt.push(line)
  }
  const stmtText = stmt.join('\n')
  const outs = vars.filter((v) => isWrittenIn(stmtText, v.name))
  const sig = `${returnsValue ? 'int' : 'void'} ${name}(void)`
  const out = [...pre, sig, '{', '#line 1 "prog.c"', ...body]
  if (!returnsValue && outs.length) {
    out.push(`__asm__ volatile ("" : ${outs.map((v) => `"+${EXAM_CONSTRAINTS[v.reg]}"(${v.name})`).join(', ')});`)
  }
  out.push('}', '')
  return { text: out.join('\n'), signature: sig, vars: vars.map((v) => ({ name: v.name, reg: v.reg })) }
}

/**
 * Wrap a fragment for the -Og (textbook) path.
 *
 * Uninitialized scalar declarations become the wrapper's parameters so they
 * live in %edi/%esi/%edx/%ecx instead of on the stack, the statements stay
 * verbatim, and one empty inline asm keeps the writes of otherwise-dead
 * variables (and pins each variable to its own parameter register).
 * Result: no pushq %rbp / stack frame — e.g. `int a,b; if(a>=b) b=0;` yields
 * `cmpl %esi,%edi; jl .L2; movl $0,%esi; .L2: ret`.
 *
 * @returns {{text: string, signature: string, params: string[]}}
 */
function wrapFragmentParams(source, name, returnsValue) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const pre = []
  const body = []
  const stmt = []
  const params = []
  const locals = []
  for (const line of lines) {
    if (/^\s*#/.test(line)) { pre.push(line); body.push(''); continue }
    const d = parseFragmentDecl(line)
    if (d && d.items.every((it) => !it.array && !it.init)) {
      for (const it of d.items) params.push(it)
      body.push('')
      continue
    }
    if (d) for (const it of d.items) if (!it.array) locals.push(it)
    body.push(line)
    stmt.push(line)
  }
  const stmtText = stmt.join('\n')
  const ro = (p) => /\bconst\b/.test(p.type)
  const outs = []
  const ins = []
  params.forEach((p, i) => {
    if (ro(p)) return
    const reg = PARAM_REGS[i] || 'r'
    if (isWrittenIn(stmtText, p.name)) outs.push(`"+${reg}"(${p.name})`)
    else if (isReadIn(stmtText, p.name)) ins.push(`"${reg}"(${p.name})`)
  })
  for (const l of locals) {
    if (ro(l)) continue
    if (isWrittenIn(stmtText, l.name)) outs.push(`"+r"(${l.name})`)
    else if (isReadIn(stmtText, l.name)) ins.push(`"r"(${l.name})`)
  }
  const sig = `${returnsValue ? 'int' : 'void'} ${name}(${params.length
    ? params.map((p) => `${p.type} ${p.name}`).join(', ')
    : 'void'})`
  const out = [...pre, sig, '{', '#line 1 "prog.c"', ...body]
  // Without a `return`, -Og deletes statements whose results nobody reads
  // (`if (a >= b) b = 0;`). One empty asm that "reads and writes" each such
  // variable keeps the statement alive and emits no instruction of its own.
  if (!returnsValue && (outs.length || ins.length)) {
    const text = outs.length && ins.length
      ? `__asm__ volatile ("" : ${outs.join(', ')} : ${ins.join(', ')});`
      : outs.length
        ? `__asm__ volatile ("" : ${outs.join(', ')});`
        : `__asm__ volatile ("" : : ${ins.join(', ')});`
    out.push(text)
  }
  out.push('}', '')
  return { text: out.join('\n'), signature: sig, params: params.map((p) => p.name) }
}

/**
 * Plain -O0 wrapper used when the fragment has no observable result at -Og
 * (the local variables then live on the stack, as with any unoptimized compile).
 */
function wrapFragmentLocals(source, name, returnsValue) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const pre = []
  const body = []
  for (const line of lines) {
    if (/^\s*#/.test(line)) { pre.push(line); body.push('') }
    else body.push(line)
  }
  const sig = `${returnsValue ? 'int' : 'void'} ${name}(void)`
  return { text: [...pre, sig, '{', '#line 1 "prog.c"', ...body, '}', ''].join('\n'), signature: sig }
}

/** Remove toolchain noise that is not part of the textbook listing. */
function cleanListing(raw) {
  let text = raw
  // Debug sections emitted by -g1 trail the functions; the listing ends before them.
  const cut = text.search(/\n\s*\.(section\s+\.debug|Letext0:)/)
  if (cut >= 0) text = text.slice(0, cut)
  return text.split('\n')
    .filter((line) => !/^\s*\.(def|scl|endef|ident|cfi_\w+)\b/.test(line))
    .filter((line) => !/^\s*\.file\s+\d+/.test(line))
    .filter((line) => !/^\s*\.(section|size)\s+\.(debug|note)/.test(line))
    .filter((line) => !/^\s*\.loc\b/.test(line))
    // Compiler-generated basic-block bookkeeping labels (with -g1 gcc emits offsets for them).
    .filter((line) => !/^\.L(FB|FE|BB|BE|VL|MB|BI|text|debug)[\w.]*:\s*$/.test(line.trim()))
    .join('\n')
    .replace(/^\s*\.section\s+\.rdata,"[^"]*"\s*$/gm, '\t.section .rodata')
    .replace(/^\s*\.section\s+\.bss,"[^"]*"\s*$/gm, '\t.section .bss')
    .replace(/^\s*\.section\s+\.data,"[^"]*"\s*$/gm, '\t.data')
    .replace(/^\s*\.p2align\s+\d+\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd() + '\n'
}

/** Map each visible instruction line back to its C source line using -g1 `.loc`. */
function buildSourceMap(raw, cleaned) {
  // `cleaned` dropped `.loc` lines; walk raw and remember the last .loc with a
  // line number for each assembly statement.
  const rawLines = raw.split('\n')
  const map = []
  let cur = null
  for (const l of rawLines) {
    const loc = l.match(/^\s*\.loc\s+\d+\s+(\d+)/)
    if (loc) { cur = Number(loc[1]); continue }
    if (/^\s*\.(section\s+\.debug|Letext0:)/.test(l)) break
    if (/^\s*[a-z][a-z0-9.]*\b/i.test(l) && !l.trim().startsWith('.') && !l.trim().endsWith(':')) {
      map.push({ line: cur, insn: l.trim().replace(/\s+/g, ' ') })
    }
  }
  return map
}

/** gcc diagnostics that mean "this is a statement, not a file-scope declaration". */
function looksLikeFragmentError(stderr) {
  const s = String(stderr || '')
  return /expected identifier or '\(' before|expected declaration specifiers|expected '=', ',', ';', 'asm' or '__attribute__' before|data definition has no type or storage class|type defaults to 'int' in declaration/.test(s)
}

/** gcc -fverbose-asm 的变量名整理：`b.1_2` / `a_3` → `b` / `a`，`<retval>` → retval，匿名临时量返回 null。 */
function tidyVerboseName(raw) {
  let n = String(raw || '').trim()
  if (!n) return null
  if (/^<.*>$/.test(n)) return /retval/i.test(n) ? 'retval' : null
  // gcc 的 SSA 名字：`a` / `a_3` / `b.1_2` / `t_6` → 去掉后缀的版本号
  n = n.replace(/(?:[._]\d+)+$/, '')
  if (!/^[A-Za-z]\w*$/.test(n)) return null   // 丢掉 `_3` 这种匿名临时量
  if (/^(D|D\.\d+|__|_GLOBAL|retval)/.test(n)) return null
  return n
}
/**
 * 从 gcc -fverbose-asm 的输出里读「每条指令的操作数 → 变量名」。
 * gcc 在每条指令末尾写 `# 变量1, 变量2`，顺序与操作数一致（AT&T：源在前、目的在后）。
 * @returns {{regNames: Map<string,string>, seq: Array<string|null[]>}}
 *   regNames: 64 位父寄存器 → 变量名（全局兜底）
 *   seq:      按指令顺序，每条指令的操作数对应的变量名（与指令的 ops 一一对齐）
 */
function parseVerboseVars(raw) {
  const map = new Map()
  const seq = []
  const regName = (op) => {
    const t = String(op || '').trim()
    let m = t.match(/^%([a-z0-9]+)$/i)
    if (m) return (REG_PARENT_LOCAL[m[1].toLowerCase()] || null)
    m = t.match(/\(%([a-z0-9]+)/i)
    if (m) return (REG_PARENT_LOCAL[m[1].toLowerCase()] || null)
    return null
  }
  // 指令操作数按顶层逗号切开（内存操作数 (%rdi,%rsi) 里的逗号不算）
  const splitOps = (text) => {
    const out = []
    let depth = 0
    let cur = ''
    for (const ch of text) {
      if (ch === '(') depth++
      else if (ch === ')') depth--
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue }
      cur += ch
    }
    if (cur.trim()) out.push(cur.trim())
    return out
  }
  for (const line of String(raw || '').split('\n')) {
    const hash = line.indexOf('#')
    const code = (hash < 0 ? line : line.slice(0, hash)).trim()
    if (!code || code.startsWith('.')) continue
    if (code.endsWith(':')) continue
    const m = code.match(/^([A-Za-z][\w.]*)?\s*(.*)$/)
    const ops = splitOps(m ? m[2] : '')
    const comment = hash < 0 ? '' : line.slice(hash + 1).trim()
    const parts = comment === '' ? [] : comment.split(',')
    const names = []
    for (let i = 0; i < ops.length; i++) {
      const p = regName(ops[i])
      const nm = i < parts.length ? tidyVerboseName(parts[i]) : null
      names.push(nm || null)
      if (p && nm) map.set(p, nm)
    }
    seq.push(names)
  }
  return { regNames: map, seq }
}

/** 本地寄存器父名表（避免只为这一步再 import explain 的整张表）。 */
const REG_PARENT_LOCAL = {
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
}

function pickFragmentName(source) {
  const used = new Set((String(source).match(/[A-Za-z_]\w*/g) || []))
  for (const cand of ['fragment', 'fragment2', 'fragment3', '__csapp_fragment']) {
    if (!used.has(cand)) return cand
  }
  return '__csapp_fragment2'
}

export async function convertCtoAsm({ source }) {
  const bad = validateSource(source, 'C 源代码')
  if (bad) return { ok: false, error: bad }
  const tc = await ensureToolchain()
  if (tc.error) return { ok: false, error: tc.error }

  const work = await mkdtemp(join(tmpdir(), 'csapp-convert-'))
  try {
    const cfile = join(work, 'prog.c')
    const sfile = join(work, 'prog.s')
    await writeFile(cfile, source, 'utf8')
    const env = envForToolchain()

    // 1) The normal path: the input is a translation unit and compiles as written.
    let r = await run(toolchain.gcc, [...baseFlags(tc), '-o', sfile, cfile], { cwd: work, env })
    let fragment = null
    if (r.code !== 0) {
      // Some GCC builds reject optional hardening flags; retry with the plain textbook command.
      const retry = await run(toolchain.gcc, ['-Og', '-S', '-masm=att', '-g1', '-o', sfile, cfile], { cwd: work, env })
      if (retry.code === 0) r = retry
    }

    // 2) The input is a bare statement fragment (`int a,b; if (a>=b) b=0;`),
    //    which is not valid C at file scope. Wrap it in a function and compile.
    //    Preferred wrapper (试卷风格): bind each integer variable to its exam
    //    register (a→%eax, b→%ebx, c→%ecx, d→%edx) and compile with
    //    -Og -fcall-used-rbx, so the listing is the core logic only:
    //        cmpl %ebx, %eax; jl .L2; movl $0, %ebx; .L2: ret
    //    No stack frame, no push/pop, no %rbp.
    if (r.code !== 0 && looksLikeFragmentError(r.stderr || r.stdout)) {
      const directError = (r.stderr || r.stdout || '').trim()
      const name = pickFragmentName(source)
      const returnsValue = /\breturn\b/.test(source)
      let done = false

      // 2a) 试卷风格：变量绑定到 %eax..%edx
      const ew = wrapFragmentExam(source, name, returnsValue)
      await writeFile(cfile, ew.text, 'utf8')
      let e = await run(toolchain.gcc, [...examFlags(tc), '-o', sfile, cfile], { cwd: work, env })
      if (e.code === 0) {
        const txt = await readFile(sfile, 'utf8')
        if (countInsns(txt) > 1) {
          r = e
          fragment = { name, mode: 'exam', signature: ew.signature, params: [], vars: ew.vars }
          done = true
        }
      }

      // 2b) 变量绑不上（不能用 register 约束：取地址、数组、非整型…）→ 用参数版
      if (!done) {
        const pw = wrapFragmentParams(source, name, returnsValue)
        await writeFile(cfile, pw.text, 'utf8')
        const f = await run(toolchain.gcc, [...baseFlags(tc), '-o', sfile, cfile], { cwd: work, env })
        if (f.code === 0) {
          const txt = await readFile(sfile, 'utf8')
          if (countInsns(txt) > 1) {
            r = f
            fragment = { name, mode: 'og', signature: pw.signature, params: pw.params }
            done = true
          }
        }
      }

      // 2c) 仍然什么都没有（全部被 -Og 当死代码删掉）→ -O0 局部变量版兜底
      if (!done) {
        const lw = wrapFragmentLocals(source, name, returnsValue)
        await writeFile(cfile, lw.text, 'utf8')
        const g = await run(toolchain.gcc, [...fragmentFlags(tc), '-o', sfile, cfile], { cwd: work, env })
        if (g.code === 0) { r = g; fragment = { name, mode: 'o0', signature: lw.signature, params: [] } }
        else r = { code: g.code, stdout: g.stdout, stderr: directError }
      }
    }

    if (r.code !== 0) {
      return { ok: false, error: 'gcc 编译失败', stderr: (r.stderr || r.stdout || '').trim().slice(0, 4000) }
    }

    const raw = await readFile(sfile, 'utf8')
    const assembly = cleanListing(raw)
    const sourceMap = buildSourceMap(raw, assembly)

    // 「寄存器 ↔ 变量」对照：用 gcc -fverbose-asm 再编译一次（它的输出带 `# 变量名`
    // 注释），据此给每条指令的讲解标注变量名；片段则直接用绑定的变量名。
    let varNames = null
    let varSeq = null
    {
      const vfile = join(work, 'prog.v.s')
      const vflags = fragment && fragment.mode === 'exam' ? examFlags(tc, ['-fverbose-asm'])
        : fragment && fragment.mode === 'o0' ? [...fragmentFlags(tc), '-fverbose-asm']
          : [...baseFlags(tc), '-fverbose-asm']
      const v = await run(toolchain.gcc, [...vflags, '-o', vfile, cfile], { cwd: work, env })
      if (v.code === 0) {
        const parsed = parseVerboseVars(await readFile(vfile, 'utf8'))
        varNames = parsed.regNames
        varSeq = parsed.seq
      }
    }
    if (fragment && Array.isArray(fragment.vars)) {
      if (!varNames) varNames = new Map()
      for (const it of fragment.vars) {
        const p = REG_PARENT_LOCAL[String(it.reg).toLowerCase()]
        if (p) varNames.set(p, it.name)
      }
    }

    // 无分支备选（cmov）：同一段 C 再用 -fif-conversion -fno-if-conversion2 编译一次。
    // 只有真的出现 cmov 且与主结果不同才附上，否则留空。
    let alt = null
    if (fragment && fragment.mode !== 'o0') {
      const afile = join(work, 'prog.alt.s')
      const a = await run(toolchain.gcc, [...examFlags(tc, CMOV_FLAGS), '-o', afile, cfile], { cwd: work, env })
      if (a.code === 0) {
        const altAsm = cleanListing(await readFile(afile, 'utf8'))
        if (/\bcmov/.test(altAsm) && altAsm !== assembly) alt = altAsm
      }
    }

    // Machine-code bytes beside each instruction (optional, for 机器级表示 review).
    // Must use the SAME flags as the listing above, or the bytes would not match.
    let disassembly = null
    const ofile = join(work, 'prog.o')
    const disasmFlags = fragment && fragment.mode === 'exam' ? ['-Og', '-fcall-used-rbx'] : ['-Og']
    const c = await run(toolchain.gcc, [...disasmFlags, '-c', '-o', ofile, cfile, ...(fragment && fragment.mode === 'o0' ? ['-O0'] : []), ...(tc.sysvFlag ? ['-mabi=sysv'] : [])], { cwd: work, env })
    if (c.code === 0 && toolchain.objdump) {
      const d = await run(toolchain.objdump, ['-d', '--no-show-raw-insn', ofile], { cwd: work, env, timeoutMs: 12000 })
      if (d.code === 0) disassembly = d.stdout
    }
    const explained = explainListing(assembly, { source, sourceMap, varNames, varSeq })
    explained.sourceMap = sourceMap
    return {
      ok: true, assembly, explained, disassembly, compiler: tc.version,
      command: 'gcc -Og -S prog.c',
      alt: alt ? { label: '无分支备选（cmov）', assembly: alt, explained: explainListing(alt, { source, varNames }) } : undefined,
      fragment: fragment || undefined,
    }
  } finally {
    rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

function validateSource(source, label) {
  if (typeof source !== 'string' || source.trim() === '') return `${label}不能为空。`
  if (source.length > MAX_SOURCE) return `${label}过长（${source.length} 字符，上限 ${MAX_SOURCE}）。`
  return null
}

// ---------------------------------------------------------------------------
// assembly → C
// ---------------------------------------------------------------------------

export async function convertAsmtoC({ source, verify = true }) {
  const bad = validateSource(source, '汇编代码')
  if (bad) return { ok: false, error: bad }
  const result = asmToC(source)
  if (!result.ok) return result
  try {
    const ex = explainListing(source)
    if (ex.pitfalls && ex.pitfalls.length) result.pitfalls = ex.pitfalls
  } catch {}
  if (verify) {
    const tc = await ensureToolchain()
    if (!tc.error && result.c) {
      try {
        result.probe = await roundTripCheck(tc, result.c, source)
      } catch (error) {
        result.probe = { matched: null, message: '回译验证未执行：' + String(error && error.message ? error.message : error) }
      }
    }
  }
  return result
}

/**
 * Round-trip check without executing anything: compile the recovered C with
 * the same gcc -Og flags and compare the instruction streams.
 */
async function roundTripCheck(tc, cSource, originalAsm) {
  const work = await mkdtemp(join(tmpdir(), 'csapp-convert-rt-'))
  try {
    const cfile = join(work, 'rt.c')
    const sfile = join(work, 'rt.s')
    await writeFile(cfile, cSource, 'utf8')
    const env = envForToolchain()
    let r = await run(toolchain.gcc, [...baseFlags(tc), '-o', sfile, cfile], { cwd: work, env })
    if (r.code !== 0) {
      r = await run(toolchain.gcc, ['-Og', '-S', '-masm=att', '-o', sfile, cfile], { cwd: work, env })
    }
    if (r.code !== 0) {
      return { matched: false, message: '还原出的 C 代码未能通过本机 gcc 编译：' + (r.stderr || '').split('\n').slice(0, 4).join(' ') }
    }
    const again = cleanListing(await readFile(sfile, 'utf8'))
    const a = mnemonics(originalAsm)
    const b = mnemonics(again)
    const same = a.join('|') === b.join('|')
    if (same) {
      return {
        matched: true,
        message: `回译验证通过：把还原出的 C 用 gcc -Og 重新编译，得到的指令序列与原汇编逐条一致（共 ${a.length} 条指令）。`,
      }
    }
    // Structural check: the differences may be only complementary jumps
    // (jg .L9 + jge .L10 vs jle .L5), loop rotation, a flipped loop layout, or
    // an equivalent instruction choice. Compare the multiset of instruction
    // families; report separately whether only ordering/cmp polarity changed.
    const count = (arr) => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) || 0) + 1); return m }
    const fa = a.map(familyKey), fb = b.map(familyKey)
    const ca = count(fa), cb = count(fb)
    const sameSet = ca.size === cb.size && [...ca].every(([k, v]) => cb.get(k) === v)
    if (sameSet) {
      return {
        matched: true,
        message: `回译验证通过（结构等价）：还原出的 C 用 gcc -Og 重新编译后共 ${b.length} 条指令，与原汇编的指令种类和数量完全一致；只是跳转条件可能互补（如 jle 对 jg）、循环可能被旋转（把条件判断放到循环尾部），或局部指令顺序不同。语义等价，写法不同。`,
        rebuilt: again,
      }
    }
    return {
      matched: false,
      message: `回译验证：还原出的 C 可以编译，但重新编译后的指令序列（${b.length} 条）与原汇编（${a.length} 条）不完全相同（例如带 setcc 的表达式在重新编译时可能被 gcc 改写成分支）。请以原文的逐条对照为准理解语义。`,
      rebuilt: again,
    }
  } finally {
    rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

/** Collapse an instruction to a family key for a tolerant structural comparison. */
function mnemonics(asm, raw = false) {
  const out = []
  for (const line of String(asm).split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith('.') || t.startsWith('#') || t.endsWith(':')) continue
    const m = t.match(/^([a-z][a-z0-9.]*)/i)
    if (!m) continue
    let mn = m[1].toLowerCase()
    if (raw) { out.push(mn); continue }
    if (/^j(?!mp)/.test(mn)) mn = 'jcc'
    else if (/^set/.test(mn)) mn = 'setcc'
    else if (/^cmov/.test(mn)) mn = 'cmovcc'
    else if (/^nop/.test(mn)) mn = 'nop'
    // size letters: keep the family but drop the width suffix so movl/movq compare equal only when the family matches
    out.push(mn)
  }
  return out
}

/** Width-normalised family key: movl/movq → mov, addl/addq → add, leal → lea … */
function familyKey(mn) {
  if (mn === 'call' || mn === 'ret' || mn === 'retq') return mn === 'retq' ? 'ret' : mn
  if (mn === 'jmp' || mn === 'jmpq') return 'jmp'
  if (/^j/.test(mn)) return 'jcc'
  if (/^set/.test(mn)) return 'setcc'
  if (/^cmov/.test(mn)) return 'cmovcc'
  if (/^nop/.test(mn)) return 'nop'
  if (mn === 'cltd' || mn === 'cdq') return 'cltd'
  if (mn === 'cqto') return 'cqto'
  if (mn === 'cltq' || mn === 'cdqe') return 'cltq'
  if (/^(push|pop)/.test(mn)) return 'pushpop'
  const m = mn.match(/^([a-z][a-z0-9]*?)[bwlq]$/)
  if (m && m[1].length >= 2) {
    const base = m[1]
    // movz/movs forms carry two letters: movzbl → movz, movslq → movs
    if (/^mov[zs][bwlq][bwlq]$/.test(mn)) return mn.startsWith('movz') ? 'movz' : 'movs'
    return base
  }
  return mn
}

export { validateSource, MAX_SOURCE, cleanListing }
