/**
 * csapp-convert — Host half of the 《计算机系统基础》C ⇄ 汇编 review plugin.
 *
 * One engine, two callers:
 *   - the Web UI calls the same-origin HTTP route `/x-csapp-convert/api/*`
 *   - the model calls the `csapp_convert` tool registered on `ctx.tools`
 *
 * The engine lives in `engine.js` (C→asm through the machine's GNU gcc),
 * `asm-to-c.js` (asm→C translator) and `explain.js` (per-instruction notes).
 */
import { convertCtoAsm, convertAsmtoC, ensureToolchain, toolchain } from './engine.js'
import { explainListing } from './explain.js'

export const name = 'csapp-convert'
// Both services must be ready before apply runs: webServer serves `/x-csapp-convert/api/*`
// for the Web UI, tools carries the `csapp_convert` tool. Declaring them here makes the
// Loader wait for them (without `inject`, ctx.get('webServer') can be undefined at
// activation time and the plugin silently registers nothing).
export const inject = ['webServer', 'tools']

const ROUTE_PREFIX = '/x-csapp-convert'
const BODY_LIMIT = 512 * 1024

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('请求内容过大（上限 512 KB）。'), { status: 413 }))
        try { req.destroy() } catch {}
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8') || '{}'
        const value = JSON.parse(text)
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return reject(Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 }))
        resolve(value)
      } catch {
        reject(Object.assign(new Error('请求体不是合法的 JSON'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

async function handle(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const path = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/api/, '') || '/'
  if (req.method === 'GET' && path === '/health') {
    const tc = await ensureToolchain()
    sendJson(res, 200, {
      ok: !tc.error,
      gcc: tc.version,
      gccPath: tc.gcc,
      sysv: tc.sysvFlag,
      objdump: toolchain.objdump,
      error: tc.error,
    })
    return
  }
  if (req.method === 'POST' && (path === '/compile' || path === '/to-c' || path === '/explain')) {
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      sendJson(res, error.status || 400, { ok: false, error: error.message })
      return
    }
    const source = typeof body.source === 'string' ? body.source : ''
    try {
      let out
      if (path === '/compile') out = await convertCtoAsm({ source })
      else if (path === '/to-c') out = await convertAsmtoC({ source })
      else out = { ok: true, ...explainListing(source) }
      sendJson(res, 200, out)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: '转换失败：' + String(error && error.message ? error.message : error).slice(0, 800) })
    }
    return
  }
  sendJson(res, 404, { ok: false, error: 'not found' })
}

// ---------------------------------------------------------------------------
// Agent tool
// ---------------------------------------------------------------------------

const TOOL_DESCRIPTION = [
  '《计算机系统基础》(袁春风) 期末复习助手：C ⇄ x86-64 AT&T 汇编互转 + 逐条讲解 + 考点提示。',
  '默认 AT&T：后缀 b/w/l/q = 8/16/32/64 位；只给核心逻辑片段，默认不输出栈帧、push/pop、函数头尾等脚手架。',
  '变量默认映射：a→%eax, b→%ebx, c→%ecx, d→%edx（C→汇编的语句片段按此绑定寄存器；汇编→C 的参数也按 a,b,c,d 命名）。',
  'action=to_asm：C→汇编。完整函数用 gcc -Og -S；语句片段会自动包进函数（变量绑定 %eax..%edx）并用 -Og 编译，得到「cmpl %ebx,%eax / jl .L2 / movl $0,%ebx / .L2:」这种试卷风格核心片段；含 if 时另附 cmov 无分支备选（alt）。',
  'action=to_c：汇编→C。跳过 push/sub/pop 栈脚手架；栈变量 -4(%rbp) 译成局部变量；cmp/test+jcc→if/else，cmov→三目，回跳→while/for；lea 是算地址不读内存；movz/movs 还原零/符号扩展。',
  'action=explain：只讲解汇编（逐条讲解 + 考点提示 pitfalls）。',
  '范围：简单分支、三目、循环、基础算术、位运算、移位、扩展；不处理浮点、SIMD、复杂结构体、库调用。',
].join('\n')

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'source'],
  properties: {
    action: { type: 'string', enum: ['to_asm', 'to_c', 'explain'], description: 'to_asm: C→汇编；to_c: 汇编→C；explain: 讲解汇编' },
    source: { type: 'string', description: 'C 源代码（to_asm）或 AT&T 汇编代码（to_c / explain）' },
  },
}

function renderToAsm(v) {
  const out = []
  if (v.fragment) {
    const vars = (v.fragment.vars || []).map((x) => `${x.name}→%${x.reg}`).join('，')
    out.push(`> 输入是语句片段（不是完整函数），已自动包成函数并用 -Og 编译：${vars ? `变量按试卷约定绑定寄存器（${vars}），` : ''}不显示栈帧、push/pop 等脚手架。`, '')
  }
  out.push('## 汇编代码（' + (v.fragment ? 'gcc -Og，语句片段（变量绑定 %eax/%ebx/%ecx/%edx）' : 'gcc -Og -S，AT&T 语法') + '）', '', '```asm', String(v.assembly).trimEnd(), '```', '')
  if (v.alt && v.alt.assembly) {
    out.push(`## ${v.alt.label || '无分支备选（cmov）'}`, '', '```asm', String(v.alt.assembly).trimEnd(), '```', '')
  }
  if (v.disassembly) out.push('## 机器码（objdump -d）', '', '```', v.disassembly.trim().slice(0, 5000), '```', '')
  out.push('## 讲解', '', v.explained.summary, '')
  for (const row of v.explained.lines) {
    if (row.kind === 'insn' || row.kind === 'label') out.push(`- \`${row.text.trim()}\` — ${row.note}`)
  }
  if (v.explained.pitfalls && v.explained.pitfalls.length) {
    out.push('', '## 考点提示', '', ...v.explained.pitfalls.map((p) => '- ' + p))
  }
  return out.join('\n')
}

function renderToC(v) {
  const out = ['## 还原的 C 代码', '', '```c', v.c.trimEnd(), '```', '', v.summary]
  if (v.probe && v.probe.message) out.push('', '**回译验证**：' + v.probe.message)
  const failed = (v.functions || []).filter((f) => !f.ok)
  if (failed.length) out.push('', '## 未自动还原的函数', '', ...failed.map((f) => `- \`${f.name}\`：${f.error}`))
  if (v.notes && v.notes.length) out.push('', '## 说明', '', ...v.notes.map((n) => '- ' + n))
  return out.join('\n')
}

function renderToolResult(action, value) {
  if (!value || value.ok !== true) {
    const detail = value && value.stderr ? '\n\n```\n' + String(value.stderr).slice(0, 3000) + '\n```' : ''
    return [{ type: 'text', text: '❌ ' + ((value && value.error) || '转换失败') + detail }]
  }
  if (action === 'to_asm') return [{ type: 'text', text: renderToAsm(value) }]
  if (action === 'to_c') return [{ type: 'text', text: renderToC(value) }]
  const lines = ['## 讲解', '', value.summary, '']
  for (const row of value.lines || []) if (row.kind === 'insn' || row.kind === 'label') lines.push(`- \`${row.text.trim()}\` — ${row.note}`)
  if (value.pitfalls && value.pitfalls.length) lines.push('', '## 考点提示', '', ...value.pitfalls.map((p) => '- ' + p))
  return [{ type: 'text', text: lines.join('\n') }]
}

export function apply(ctx) {
  // 1) Same-origin API for the Web UI (the client bundle calls it with fetch).
  const web = (ctx && ctx.webServer) || (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (web && typeof web.register === 'function') {
    ctx.effect(() => web.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      auth: 'anonymous',
      handler: (req, res) => { handle(req, res).catch((error) => { try { sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) }) } catch {} }) },
    }), 'csapp-convert: web route')
  }

  // 2) Agent tool: the assistant can run the same conversions for the user.
  const tools = (ctx && ctx.tools) || (typeof ctx.get === 'function' ? ctx.get('tools') : undefined)
  if (tools && typeof tools.register === 'function') {
    ctx.effect(() => tools.register({
      name: 'csapp_convert',
      description: TOOL_DESCRIPTION,
      parameters: TOOL_PARAMETERS,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => renderToolResult(args && args.action, value),
      },
      execute: async (args) => {
        const action = args && args.action
        const source = args && typeof args.source === 'string' ? args.source : ''
        if (action === 'to_asm') return convertCtoAsm({ source })
        if (action === 'to_c') return convertAsmtoC({ source })
        if (action === 'explain') return { ok: true, ...explainListing(source) }
        return { ok: false, error: 'unknown action: ' + String(action) }
      },
    }), 'csapp-convert: tool')
  }
}

export default { name, inject, apply }
