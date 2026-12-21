/**
 * csapp-convert — browser half.
 *
 * Registers one Conversation view ("C ⇄ 汇编") beside 对话 / 执行轨迹. The view
 * talks to the Host half through the same-origin route `/x-csapp-convert/api/*`
 * (C → assembly runs gcc on the Host; assembly → C runs the Host translator).
 *
 * This is a hand-written lazy-CJS client bundle, same contract as the built-in
 * DSH client plugins: executing the script only registers a factory; module
 * code runs when the Loader materializes the plugin.
 */
window.__ModuleLoader__.load({
  id: 'dsh-csapp-convert',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { useState, useRef, useCallback, useEffect } = React

    const NS = 'csappConvert'
    const API = '/x-csapp-convert/api'
    const PANEL_ID = 'csapp-convert'

    // Filled in apply(): the layout service lets the panel's Back button return
    // to the conversation (the same call the workspace sidebar makes).
    let layoutCtx = null
    function goBackToChat() {
      try {
        const layout = (layoutCtx && typeof layoutCtx.get === 'function' ? layoutCtx.get('layout') : undefined) || (layoutCtx && layoutCtx.layout)
        if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(null)
      } catch (_e) {}
    }
    const MONO = 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace)'

    // ------------------------------------------------------------------
    // Copy (also registered with the Client locale service)
    // ------------------------------------------------------------------
    const ZH = {
      tab: 'C ⇄ 汇编',
      panel: 'C ⇄ 汇编复习',
      back: '← 返回对话',
      title: 'C 语言 ⇄ x86-64 汇编',
      subtitle: '《计算机系统基础》（袁春风 第 3 版）· gcc -Og · AT&T 语法 · System V 调用约定',
      modeC2A: 'C → 汇编',
      modeA2C: '汇编 → C',
      cTitle: 'C 源代码',
      asmTitle: 'AT&T 汇编',
      outTitle: '转换结果',
      outTitleC: '还原出的 C 代码',
      runC2A: '转换为汇编',
      runA2C: '还原为 C',
      running: '转换中…',
      clear: '清空',
      copy: '复制',
      copied: '已复制',
      example: '示例',
      cPlaceholder: '在这里粘贴 C 代码，例如一个求和循环或递归函数。\nCtrl + Enter 开始转换。',
      asmPlaceholder: '在这里粘贴 AT&T 汇编（gcc -Og -S 的输出），例如：\n\n\tsum:\n\t\tmovl\t$1, %eax\n\t\tmovl\t$0, %edx\n\t\tjmp\t.L2\n\t.L3:\n\t\taddl\t%eax, %edx\n\t\taddl\t$1, %eax\n\t.L2:\n\t\tcmpl\t%edi, %eax\n\t\tjle\t.L3\n\t\tmovl\t%edx, %eax\n\t\tret',
      hintRun: '按 Ctrl + Enter 运行',
      gccReady: 'gcc 就绪',
      gccMissing: '未找到 gcc',
      gccChecking: '正在检查 gcc…',
      showNotes: '指令讲解',
      showDirectives: '伪指令',
      machineCode: '机器码（objdump -d）',
      mapping: '指令 → C 对照',
      toAsmResult: '汇编代码（gcc -Og -S）',
      tryAsm: '用这段汇编练习：汇编 → C',
      probeOk: '回译验证',
      unsupported: '未能自动还原的部分',
      failedTitle: '转换失败',
      emptyOut: '转换结果会显示在这里。左侧写好代码后点「{btn}」或按 Ctrl + Enter。',
      errHttp: '无法连接插件的本地服务（{msg}）。请确认插件已启用并重启会话页面后再试。',
      exSum: '循环求和',
      exFact: '递归阶乘',
      exMax: '三目运算',
      exFrag: '语句片段（if）',
      exAsm: '求和循环的汇编',
      cSrcLine: 'C 第 {line} 行',
      fragmentNote: '这是一段语句片段（不是完整函数），已自动包成函数再用 -Og 编译：{vars}。默认不显示栈帧、push/pop、函数头尾等脚手架，只给核心逻辑片段。',
      fragmentTitle: '汇编代码（gcc -Og，语句片段）',
      cmovAlt: '无分支备选（cmov）',
      pitfalls: '考点提示',
      varMap: '变量 ↔ 寄存器：',
      retvalVar: '返回值',
      emptySource: '请先输入要转换的代码。',
    }
    const EN = {
      tab: 'C ⇄ asm',
      panel: 'C ⇄ assembly',
      back: '← Back to chat',
      title: 'C ⇄ x86-64 assembly',
      subtitle: 'Introduction to Computer Systems (Yuan Chunfeng, 3rd ed.) · gcc -Og · AT&T syntax · System V ABI',
      modeC2A: 'C → assembly',
      modeA2C: 'Assembly → C',
      cTitle: 'C source',
      asmTitle: 'AT&T assembly',
      outTitle: 'Result',
      outTitleC: 'Recovered C code',
      runC2A: 'Compile to assembly',
      runA2C: 'Translate to C',
      running: 'Working…',
      clear: 'Clear',
      copy: 'Copy',
      copied: 'Copied',
      example: 'Examples',
      cPlaceholder: 'Paste C code here — a summing loop, a recursive function…\nCtrl + Enter runs the conversion.',
      asmPlaceholder: 'Paste AT&T assembly (the output of gcc -Og -S) here.',
      hintRun: 'Press Ctrl + Enter to run',
      gccReady: 'gcc ready',
      gccMissing: 'gcc not found',
      gccChecking: 'Checking gcc…',
      showNotes: 'Notes',
      showDirectives: 'Directives',
      machineCode: 'Machine code (objdump -d)',
      mapping: 'Instruction → C',
      toAsmResult: 'Assembly (gcc -Og -S)',
      tryAsm: 'Practise assembly → C with this listing',
      probeOk: 'Round-trip check',
      unsupported: 'Not translated automatically',
      failedTitle: 'Conversion failed',
      emptyOut: 'The result appears here. Write code on the left, then press “{btn}” or Ctrl + Enter.',
      errHttp: 'Cannot reach the plugin’s local service ({msg}). Make sure the plugin is enabled and reload the session page.',
      exSum: 'Summing loop',
      exFact: 'Recursive factorial',
      exMax: 'Conditional expression',
      exFrag: 'Statement fragment (if)',
      exAsm: 'Summing loop assembly',
      cSrcLine: 'C line {line}',
      fragmentNote: 'This is a statement fragment rather than a complete function, so it was wrapped in a function and compiled at -Og: {vars}. Stack frames, push/pop and prologue/epilogue scaffolding are hidden — only the core logic is shown.',
      fragmentTitle: 'Assembly (gcc -Og, statement fragment)',
      cmovAlt: 'Branch-free alternative (cmov)',
      pitfalls: 'Exam tips',
      varMap: 'Variables ↔ registers: ',
      retvalVar: 'return value',
      emptySource: 'Enter some code to convert first.',
    }

    // ------------------------------------------------------------------
    // Built-in examples
    // ------------------------------------------------------------------
    const EX_C = {
      sum: [
        'int sum(int n)',
        '{',
        '    int s = 0;',
        '    for (int i = 1; i <= n; i++)',
        '        s += i;',
        '    return s;',
        '}',
      ].join('\n'),
      fact: [
        'int fact(int n)',
        '{',
        '    if (n <= 1)',
        '        return 1;',
        '    return n * fact(n - 1);',
        '}',
      ].join('\n'),
      max: [
        'int max(int a, int b)',
        '{',
        '    return a > b ? a : b;',
        '}',
      ].join('\n'),
      frag: [
        'int a, b;',
        '',
        'if (a >= b)',
        '    b = 0;',
      ].join('\n'),
    }
    const EX_ASM = [
      'sum:',
      '    movl    $1, %eax',
      '    movl    $0, %edx',
      '    jmp     .L2',
      '.L3:',
      '    addl    %eax, %edx',
      '    addl    $1, %eax',
      '.L2:',
      '    cmpl    %edi, %eax',
      '    jle     .L3',
      '    movl    %edx, %eax',
      '    ret',
    ].join('\n')

    // ------------------------------------------------------------------
    // Styles (theme tokens only; rendered by the component, removed on unmount)
    // ------------------------------------------------------------------
    const CSS = `
      .dsh-csapp-view { height: 100%; min-height: 0; overflow: auto; box-sizing: border-box; padding: 18px 24px 96px; color: var(--dsw-alias-label-primary); background: transparent; font-size: 13px; line-height: 1.55; }
      .dsh-csapp-view * { box-sizing: border-box; }
      .dsh-csapp-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 14px; flex-wrap: wrap; }
      .dsh-csapp-title { margin: 0; font-size: 18px; line-height: 1.35; font-weight: 600; letter-spacing: 0.2px; }
      .dsh-csapp-sub { margin: 3px 0 0; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-status { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; background: var(--dsw-alias-bg-base); }
      .dsh-csapp-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); flex: none; }
      .dsh-csapp-dot.ok { background: var(--dsw-alias-state-success-primary); }
      .dsh-csapp-dot.bad { background: var(--dsw-alias-state-error-primary); }
      .dsh-csapp-modes { display: inline-flex; gap: 2px; padding: 3px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); margin-bottom: 14px; }
      .dsh-csapp-mode { border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; font-weight: 500; height: 28px; padding: 0 14px; border-radius: 8px; cursor: pointer; white-space: nowrap; }
      .dsh-csapp-mode:hover { color: var(--dsw-alias-label-primary); }
      .dsh-csapp-mode[aria-selected="true"] { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); font-weight: 600; }
      .dsh-csapp-mode:focus-visible, .dsh-csapp-btn:focus-visible, .dsh-csapp-linkbtn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .dsh-csapp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); gap: 14px; align-items: start; }
      .dsh-csapp-pane { min-width: 0; display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
      .dsh-csapp-pane-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); min-height: 40px; flex-wrap: wrap; }
      .dsh-csapp-pane-title { font-size: 13px; font-weight: 600; white-space: nowrap; }
      .dsh-csapp-examples { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
      .dsh-csapp-examples-label { font-size: 12px; color: var(--dsw-alias-label-secondary); margin-right: 2px; }
      .dsh-csapp-chip { border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; height: 24px; padding: 0 8px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
      .dsh-csapp-chip:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
      .dsh-csapp-pane-body { padding: 12px 14px 14px; min-width: 0; }
      .dsh-csapp-textarea { display: block; width: 100%; min-height: 236px; resize: vertical; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: ${MONO}; font-size: 12.5px; line-height: 1.62; padding: 10px 12px; outline: none; tab-size: 4; white-space: pre; overflow: auto; }
      .dsh-csapp-textarea::placeholder { color: var(--dsw-alias-label-secondary); opacity: .8; }
      .dsh-csapp-textarea:focus { border-color: var(--dsw-alias-label-primary); }
      .dsh-csapp-actions { display: flex; align-items: center; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
      .dsh-csapp-spacer { flex: 1 1 auto; }
      .dsh-csapp-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer; white-space: nowrap; }
      .dsh-csapp-btn:hover { background: var(--dsw-alias-bg-layer-2); }
      .dsh-csapp-btn:disabled { opacity: .5; cursor: default; background: transparent; }
      .dsh-csapp-btn.primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 600; }
      .dsh-csapp-btn.primary:hover { opacity: .9; background: var(--dsw-alias-brand-primary); }
      .dsh-csapp-btn.small { height: 26px; padding: 0 9px; font-size: 12px; border-radius: 7px; }
      .dsh-csapp-hint { font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-linkbtn { border: none; background: transparent; padding: 0; color: inherit; font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
      .dsh-csapp-empty { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; padding: 22px 16px; color: var(--dsw-alias-label-secondary); font-size: 13px; text-align: center; line-height: 1.7; }
      .dsh-csapp-error { border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-2); }
      .dsh-csapp-error-title { font-weight: 600; color: var(--dsw-alias-state-error-primary); margin-bottom: 4px; }
      .dsh-csapp-error pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-family: ${MONO}; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-primary); }
      .dsh-csapp-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
      .dsh-csapp-meta-title { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-tools { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .dsh-csapp-tool { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); cursor: pointer; user-select: none; white-space: nowrap; }
      .dsh-csapp-tool input { margin: 0; accent-color: var(--dsw-alias-brand-primary); }
      .dsh-csapp-code { margin: 0; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-family: ${MONO}; font-size: 12.5px; line-height: 1.62; white-space: pre; overflow: auto; tab-size: 4; color: var(--dsw-alias-label-primary); }
      .dsh-csapp-listing { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); padding: 6px 0; overflow: auto; max-height: 560px; }
      .dsh-csapp-row { display: grid; grid-template-columns: 30px minmax(0, 1fr); column-gap: 8px; padding: 2px 12px 2px 8px; }
      .dsh-csapp-row.insn:hover { background: var(--dsw-alias-bg-layer-1); }
      .dsh-csapp-rownum { font-family: ${MONO}; font-size: 11px; line-height: 1.62; color: var(--dsw-alias-label-secondary); opacity: .7; text-align: right; user-select: none; padding-top: 1px; }
      .dsh-csapp-insn { font-family: ${MONO}; font-size: 12.5px; line-height: 1.62; white-space: pre; overflow-wrap: anywhere; }
      .dsh-csapp-insn.fnlabel { font-weight: 700; color: var(--dsw-alias-label-primary); }
      .dsh-csapp-insn.lclabel { color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-insn.bad { color: var(--dsw-alias-state-error-primary); }
      .dsh-csapp-note { grid-column: 2; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-secondary); padding: 0 0 4px; overflow-wrap: anywhere; }
      .dsh-csapp-note .crun { display: inline-block; margin-left: 6px; padding: 0 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 5px; font-family: ${MONO}; font-size: 11px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-base); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
      .dsh-csapp-summary { font-size: 12.5px; line-height: 1.65; color: var(--dsw-alias-label-secondary); margin: 8px 0 0; }
      .dsh-csapp-section { margin-top: 10px; }
      .dsh-csapp-details { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
      .dsh-csapp-details > summary { cursor: pointer; padding: 8px 12px; font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-secondary); user-select: none; list-style: none; display: flex; align-items: center; gap: 6px; }
      .dsh-csapp-details > summary::-webkit-details-marker { display: none; }
      .dsh-csapp-details > summary::before { content: '▸'; font-size: 11px; display: inline-block; transition: transform .12s ease; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-details[open] > summary::before { transform: rotate(90deg); }
      .dsh-csapp-details > summary:hover { color: var(--dsw-alias-label-primary); }
      .dsh-csapp-details-body { border-top: 1px solid var(--dsw-alias-border-l1); padding: 8px 12px; }
      .dsh-csapp-probe { display: flex; align-items: flex-start; gap: 8px; margin-top: 10px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; font-size: 12.5px; line-height: 1.6; background: var(--dsw-alias-bg-layer-2); }
      .dsh-csapp-badge { flex: none; display: inline-flex; align-items: center; justify-content: center; height: 18px; padding: 0 6px; border-radius: 5px; font-size: 11px; font-weight: 600; border: 1px solid currentColor; white-space: nowrap; margin-top: 1px; }
      .dsh-csapp-badge.ok { color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, var(--dsw-alias-label-primary)); }
      .dsh-csapp-badge.warn { color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-label-primary)); }
      .dsh-csapp-badge.bad { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 60%, var(--dsw-alias-label-primary)); }
      .dsh-csapp-list { margin: 6px 0 0; padding-left: 18px; font-size: 12.5px; line-height: 1.65; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-list li { margin: 2px 0; }
      .dsh-csapp-map { display: flex; flex-direction: column; gap: 5px; }
      .dsh-csapp-maprow { display: grid; grid-template-columns: minmax(0, 0.9fr) 16px minmax(0, 1.1fr); gap: 6px; align-items: baseline; font-family: ${MONO}; font-size: 12px; line-height: 1.55; }
      .dsh-csapp-maprow .a { white-space: pre-wrap; overflow-wrap: anywhere; }
      .dsh-csapp-maprow .arrow { color: var(--dsw-alias-label-secondary); text-align: center; font-family: inherit; }
      .dsh-csapp-maprow .c { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-sugar { display: inline-flex; align-items: center; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
      .dsh-csapp-muted { color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
      .dsh-csapp-fragment { margin: 0 0 8px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-left: 3px solid var(--dsw-alias-state-warn-primary); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-pitfalls { margin: 10px 0 0; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-left: 3px solid var(--dsw-alias-brand-primary); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
      .dsh-csapp-pitfalls-title { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary); margin-bottom: 2px; }
      .dsh-csapp-pitfalls .dsh-csapp-list { margin: 4px 0 0; }
      .dsh-csapp-varmap { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0 0 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-varmap-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-varchip { font-family: ${MONO}; font-size: 11.5px; padding: 2px 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); white-space: nowrap; }
      .dsh-csapp-foot { margin-top: 12px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .dsh-csapp-back { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px; margin-bottom: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
      .dsh-csapp-back:hover { background: var(--dsw-alias-bg-layer-2); }
      .dsh-csapp-back:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      /* In the sidebar-panel seat the view fills the centre column; keep a
         bottom reserve so the last line clears the composer overlay. */
      .dsh-csapp-view.is-panel { height: 100%; padding-bottom: 110px; }
      .dsh-csapp-view.is-panel .dsh-csapp-head { margin-top: 4px; }
      @media (max-width: 720px) { .dsh-csapp-view { padding: 14px 14px 60px; } }
    `

    // ------------------------------------------------------------------
    // Host API
    // ------------------------------------------------------------------
    async function apiGet(path) {
      const res = await fetch(API + path, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      return res.json()
    }
    async function apiPost(path, body) {
      const res = await fetch(API + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      let data
      try { data = JSON.parse(text) } catch { throw new Error('HTTP ' + res.status) }
      return data
    }

    // ------------------------------------------------------------------
    // Small presentational helpers
    // ------------------------------------------------------------------
    function formatErr(e) {
      const msg = e && e.message ? e.message : String(e)
      return msg
    }

    function ErrorBox({ t, error, stderr }) {
      return h('div', { className: 'dsh-csapp-error', role: 'alert' },
        h('div', { className: 'dsh-csapp-error-title' }, t('failedTitle')),
        h('div', null, error || ''),
        stderr ? h('pre', null, stderr) : null,
      )
    }

    function AsmListing({ t, explained, showNotes, showDirectives }) {
      const lines = explained.lines || []
      const rows = []
      let seq = 0
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i]
        if (l.kind === 'blank') continue
        if (l.kind === 'directive' && !showDirectives) continue
        if (l.kind === 'other') continue
        if (l.kind === 'comment') continue
        if (l.kind === 'insn') seq += 1
        const isFnLabel = l.kind === 'label' && !/^\.L/.test(l.text)
        const cls = 'dsh-csapp-insn' + (isFnLabel ? ' fnlabel' : l.kind === 'label' ? ' lclabel' : '') + (l.kind === 'directive' ? ' lclabel' : '')
        rows.push(h('div', { className: 'dsh-csapp-row ' + l.kind, key: i },
          h('span', { className: 'dsh-csapp-rownum', 'aria-hidden': 'true' }, l.kind === 'insn' ? String(seq) : ''),
          h('code', { className: cls }, l.text.replace(/\t/g, '    ')),
          showNotes && l.note ? h('div', { className: 'dsh-csapp-note' },
            l.note,
            l.cSource ? h('span', { className: 'crun', title: l.cSource }, t('cSrcLine', { line: l.cLine }) + ': ' + l.cSource) : null,
          ) : null,
        ))
      }
      return h('div', { className: 'dsh-csapp-listing', role: 'list' }, rows.length ? rows : h('div', { className: 'dsh-csapp-muted', style: { padding: '8px 12px' } }, '—'))
    }

    function CopyButton({ t, text }) {
      const [copied, setCopied] = useState(false)
      const onCopy = useCallback(() => {
        const done = () => { setCopied(true); setTimeout(() => setCopied(false), 1600) }
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => {})
        } catch {}
      }, [text])
      return h('button', { type: 'button', className: 'dsh-csapp-btn small', onClick: onCopy }, copied ? t('copied') : t('copy'))
    }

    // ------------------------------------------------------------------
    // Result views
    // ------------------------------------------------------------------
    function ToAsmResult({ t, data, showNotes, showDirectives, onTryAsm }) {
      const ex = data.explained || { lines: [], summary: '' }
      const frag = data.fragment
      const varsText = frag && frag.vars && frag.vars.length
        ? frag.vars.map((v) => v.name + '→%' + v.reg).join('、')
        : (frag ? '（无可绑定变量）' : '')
      return h('div', null,
        h('div', { className: 'dsh-csapp-meta' },
          h('span', { className: 'dsh-csapp-meta-title' }, frag ? t('fragmentTitle') : t('toAsmResult')),
          h('span', { className: 'dsh-csapp-tools' },
            h('label', { className: 'dsh-csapp-tool' },
              h('input', { type: 'checkbox', checked: showNotes.value, onChange: (e) => showNotes.onChange(e.target.checked) }), t('showNotes')),
            h('label', { className: 'dsh-csapp-tool' },
              h('input', { type: 'checkbox', checked: showDirectives.value, onChange: (e) => showDirectives.onChange(e.target.checked) }), t('showDirectives')),
            h(CopyButton, { t, text: data.assembly }),
          ),
        ),
        frag ? h('div', { className: 'dsh-csapp-fragment' }, t('fragmentNote', { vars: varsText })) : null,
        (ex.vars && ex.vars.length) ? h('div', { className: 'dsh-csapp-varmap' },
          h('span', { className: 'dsh-csapp-varmap-title' }, t('varMap')),
          ex.vars.map((v, i) => h('code', { className: 'dsh-csapp-varchip', key: i },
            (v.name === 'retval' ? t('retvalVar') : v.name) + ' ↔ %' + (v.sample || v.reg))),
        ) : null,
        h(AsmListing, { t, explained: ex, showNotes: showNotes.value, showDirectives: showDirectives.value }),
        ex.summary ? h('p', { className: 'dsh-csapp-summary' }, ex.summary) : null,
        (ex.pitfalls && ex.pitfalls.length) ? h('div', { className: 'dsh-csapp-pitfalls' },
          h('div', { className: 'dsh-csapp-pitfalls-title' }, t('pitfalls')),
          h('ul', { className: 'dsh-csapp-list' }, ex.pitfalls.map((p, i) => h('li', { key: i }, p))),
        ) : null,
        (data.alt && data.alt.assembly) ? h('div', { className: 'dsh-csapp-section' },
          h('details', { className: 'dsh-csapp-details', open: false },
            h('summary', null, data.alt.label || t('cmovAlt')),
            h('div', { className: 'dsh-csapp-details-body' },
              h('pre', { className: 'dsh-csapp-code' }, data.alt.assembly.trim()),
              (data.alt.explained && data.alt.explained.summary) ? h('p', { className: 'dsh-csapp-summary' }, data.alt.explained.summary) : null,
            ),
          ),
        ) : null,
        data.disassembly ? h('div', { className: 'dsh-csapp-section' },
          h('details', { className: 'dsh-csapp-details' },
            h('summary', null, t('machineCode')),
            h('div', { className: 'dsh-csapp-details-body' }, h('pre', { className: 'dsh-csapp-code' }, data.disassembly.trim())),
          ),
        ) : null,
        h('div', { className: 'dsh-csapp-sugar' },
          frag ? null : h('button', { type: 'button', className: 'dsh-csapp-btn small', onClick: onTryAsm }, '→ ' + t('tryAsm')),
        ),
      )
    }

    function ToCResult({ t, data, onCopyState }) {
      const failed = (data.functions || []).filter((f) => !f.ok)
      const probe = data.probe
      return h('div', null,
        h('div', { className: 'dsh-csapp-meta' },
          h('span', { className: 'dsh-csapp-meta-title' }, t('outTitleC')),
          h('span', { className: 'dsh-csapp-tools' }, h(CopyButton, { t, text: data.c })),
        ),
        h('pre', { className: 'dsh-csapp-code' }, data.c.trimEnd()),
        probe ? h('div', { className: 'dsh-csapp-probe' },
          h('span', { className: 'dsh-csapp-badge ' + (probe.matched === true ? 'ok' : probe.matched === false ? 'warn' : 'bad') }, t('probeOk')),
          h('span', null, probe.message),
        ) : null,
        (data.notes && data.notes.length) ? h('ul', { className: 'dsh-csapp-list' }, data.notes.map((n, i) => h('li', { key: i }, n))) : null,
        (data.pitfalls && data.pitfalls.length) ? h('div', { className: 'dsh-csapp-pitfalls' },
          h('div', { className: 'dsh-csapp-pitfalls-title' }, t('pitfalls')),
          h('ul', { className: 'dsh-csapp-list' }, data.pitfalls.map((p, i) => h('li', { key: i }, p))),
        ) : null,
        failed.length ? h('div', { className: 'dsh-csapp-section' },
          h('div', { className: 'dsh-csapp-meta-title' }, t('unsupported')),
          h('ul', { className: 'dsh-csapp-list' }, failed.map((f, i) => h('li', { key: i }, h('code', { style: { fontFamily: MONO } }, f.name), '：' + f.error))),
        ) : null,
        (data.instructions && data.instructions.length) ? h('div', { className: 'dsh-csapp-section' },
          h('details', { className: 'dsh-csapp-details' },
            h('summary', null, t('mapping') + ' · ' + data.instructions.length),
            h('div', { className: 'dsh-csapp-details-body' },
              h('div', { className: 'dsh-csapp-map' }, data.instructions.map((row, i) => h('div', { className: 'dsh-csapp-maprow', key: i },
                h('span', { className: 'a' }, row.text),
                h('span', { className: 'arrow' }, '→'),
                h('span', { className: 'c' }, row.note),
              ))),
            ),
          ),
        ) : null,
      )
    }

    // ------------------------------------------------------------------
    // The view component
    // ------------------------------------------------------------------
    function CsappConvertView(props) {
      const rawT = props.t
      const inPanel = props.__panel === true
      const dict = ZH
      const t = useCallback((key, params) => {
        let s = rawT ? rawT(key, params) : undefined
        if (s === undefined || s === key || s === '') s = dict[key] !== undefined ? dict[key] : key
        if (params && typeof s === 'string') for (const k of Object.keys(params)) s = s.split('{' + k + '}').join(String(params[k]))
        return s
      }, [rawT])

      const [mode, setMode] = useState('c2a')
      const [cSource, setCSource] = useState(EX_C.sum)
      const [asmSource, setAsmSource] = useState('')
      const [result, setResult] = useState(null)
      const [busy, setBusy] = useState(false)
      const [reqError, setReqError] = useState(null)
      const [showNotes, setShowNotes] = useState(true)
      const [showDirectives, setShowDirectives] = useState(false)
      const [health, setHealth] = useState({ state: 'checking', gcc: '', error: '' })
      const [active, setActive] = useState(true)
      const reqId = useRef(0)
      const alive = useRef(true)
      const inputRef = useRef(null)
      const started = useRef(false)

      useEffect(() => {
        alive.current = true
        apiGet('/health').then((h) => { if (alive.current) setHealth(h && h.ok ? { state: 'ok', gcc: h.gcc || '', error: '' } : { state: 'bad', gcc: '', error: (h && h.error) || '' }) },
          (e) => { if (alive.current) setHealth({ state: 'bad', gcc: '', error: formatErr(e) }) })
        return () => { alive.current = false; reqId.current += 1 }
      }, [])

      const run = useCallback(async (m, srcC, srcA) => {
        const m0 = m || mode
        const source = m0 === 'c2a' ? (srcC !== undefined ? srcC : cSource) : (srcA !== undefined ? srcA : asmSource)
        if (!source || !source.trim()) { setReqError(t('emptySource')); setResult(null); return }
        const id = ++reqId.current
        setBusy(true); setReqError(null)
        try {
          const data = await apiPost(m0 === 'c2a' ? '/compile' : '/to-c', { source })
          if (!alive.current || id !== reqId.current) return
          setResult({ mode: m0, data })
        } catch (e) {
          if (!alive.current || id !== reqId.current) return
          setResult(null)
          setReqError(t('errHttp', { msg: formatErr(e) }))
        } finally {
          if (alive.current && id === reqId.current) setBusy(false)
        }
      }, [mode, cSource, asmSource, t])

      // First impression: convert the built-in example once.
      useEffect(() => {
        if (started.current) return
        started.current = true
        run('c2a', EX_C.sum, '')
      }, [])

      const switchMode = useCallback((m) => {
        setMode((prev) => {
          if (prev !== m) { setResult(null); setReqError(null) }
          return m
        })
      }, [])

      const loadExampleC = useCallback((key) => { setCSource(EX_C[key]); setMode('c2a'); setResult(null); setReqError(null) }, [])
      const loadExampleAsm = useCallback(() => { setAsmSource(EX_ASM); setMode('a2c'); setResult(null); setReqError(null) }, [])
      const clearInput = useCallback(() => { if (mode === 'c2a') setCSource(''); else setAsmSource(''); setResult(null); setReqError(null) }, [mode])
      const onKeyDown = useCallback((e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run() } }, [run])
      const tryAsmFromResult = useCallback(() => {
        const asm = result && result.mode === 'c2a' && result.data && result.data.assembly ? result.data.assembly : ''
        if (!asm) return
        setAsmSource(asm); setMode('a2c'); setReqError(null)
        run('a2c', cSource, asm)
      }, [result, cSource, run])

      const notesState = { value: showNotes, onChange: setShowNotes }
      const dirState = { value: showDirectives, onChange: setShowDirectives }
      // Only show a result that belongs to the mode currently selected.
      const shown = result && result.mode === mode ? result : null

      const gccShort = (() => {
        const raw = String(health.gcc || '')
        const ver = (raw.match(/(\d+\.\d+(?:\.\d+)?)/) || [])[1] || ''
        const tag = /msys2/i.test(raw) ? 'MSYS2' : /mingw/i.test(raw) ? 'MinGW' : ''
        return [ver, tag ? '(' + tag + ')' : ''].filter(Boolean).join(' ')
      })()
      const statusText = health.state === 'ok' ? (t('gccReady') + (gccShort ? ' · ' + gccShort : ''))
        : health.state === 'checking' ? t('gccChecking') : t('gccMissing')

      const cEx = [['sum', 'exSum'], ['fact', 'exFact'], ['max', 'exMax'], ['frag', 'exFrag']]

      return h('div', { className: 'dsh-csapp-view' + (inPanel ? ' is-panel' : '') },
        h('style', null, CSS),
        inPanel ? h('button', { type: 'button', className: 'dsh-csapp-back', onClick: goBackToChat }, t('back')) : null,
        h('div', { className: 'dsh-csapp-head' },
          h('div', null,
            h('h1', { className: 'dsh-csapp-title' }, t('title')),
            h('p', { className: 'dsh-csapp-sub' }, t('subtitle')),
          ),
          h('div', { className: 'dsh-csapp-status', title: health.error || undefined },
            h('span', { className: 'dsh-csapp-dot ' + (health.state === 'ok' ? 'ok' : health.state === 'bad' ? 'bad' : '') }),
            statusText,
          ),
        ),
        h('div', { className: 'dsh-csapp-modes', role: 'tablist', 'aria-label': t('title') },
          h('button', { type: 'button', role: 'tab', 'aria-selected': mode === 'c2a', className: 'dsh-csapp-mode', onClick: () => switchMode('c2a') }, t('modeC2A')),
          h('button', { type: 'button', role: 'tab', 'aria-selected': mode === 'a2c', className: 'dsh-csapp-mode', onClick: () => switchMode('a2c') }, t('modeA2C')),
        ),
        h('div', { className: 'dsh-csapp-grid' },
          // ---- input pane ----
          h('section', { className: 'dsh-csapp-pane', 'aria-label': mode === 'c2a' ? t('cTitle') : t('asmTitle') },
            h('div', { className: 'dsh-csapp-pane-head' },
              h('span', { className: 'dsh-csapp-pane-title' }, mode === 'c2a' ? t('cTitle') : t('asmTitle')),
              h('span', { className: 'dsh-csapp-examples' },
                h('span', { className: 'dsh-csapp-examples-label' }, t('example')),
                mode === 'c2a'
                  ? cEx.map(([k, label]) => h('button', { key: k, type: 'button', className: 'dsh-csapp-chip', onClick: () => loadExampleC(k) }, t(label)))
                  : h('button', { type: 'button', className: 'dsh-csapp-chip', onClick: loadExampleAsm }, t('exAsm')),
              ),
            ),
            h('div', { className: 'dsh-csapp-pane-body' },
              mode === 'c2a'
                ? h('textarea', {
                    ref: inputRef, className: 'dsh-csapp-textarea', value: cSource, spellCheck: false, 'aria-label': t('cTitle'),
                    placeholder: t('cPlaceholder'), onChange: (e) => setCSource(e.target.value), onKeyDown,
                  })
                : h('textarea', {
                    ref: inputRef, className: 'dsh-csapp-textarea', value: asmSource, spellCheck: false, 'aria-label': t('asmTitle'),
                    placeholder: t('asmPlaceholder'), onChange: (e) => setAsmSource(e.target.value), onKeyDown,
                  }),
              h('div', { className: 'dsh-csapp-actions' },
                h('button', { type: 'button', className: 'dsh-csapp-btn primary', disabled: busy, onClick: () => run() },
                  busy ? t('running') : (mode === 'c2a' ? t('runC2A') : t('runA2C')),
                ),
                h('button', { type: 'button', className: 'dsh-csapp-btn', disabled: busy, onClick: clearInput }, t('clear')),
                h('span', { className: 'dsh-csapp-spacer' }),
                h('span', { className: 'dsh-csapp-hint' }, t('hintRun')),
              ),
            ),
          ),
          // ---- result pane ----
          h('section', { className: 'dsh-csapp-pane', 'aria-label': t('outTitle') },
            h('div', { className: 'dsh-csapp-pane-head' },
              h('span', { className: 'dsh-csapp-pane-title' }, t('outTitle')),
              busy ? h('span', { className: 'dsh-csapp-hint' }, t('running')) : null,
            ),
            h('div', { className: 'dsh-csapp-pane-body' },
              reqError ? h(ErrorBox, { t, error: reqError })
                : shown && shown.data && shown.data.ok === false ? h(ErrorBox, { t, error: shown.data.error, stderr: shown.data.stderr })
                : shown && shown.mode === 'c2a' ? h(ToAsmResult, { t, data: shown.data, showNotes: notesState, showDirectives: dirState, onTryAsm: tryAsmFromResult })
                : shown && shown.mode === 'a2c' ? h(ToCResult, { t, data: shown.data })
                : h('div', { className: 'dsh-csapp-empty' }, t('emptyOut', { btn: mode === 'c2a' ? t('runC2A') : t('runA2C') })),
            ),
          ),
        ),
      )
    }

    // Sidebar panel seat: same view, flagged so it shows a "back to chat" button.
    function CsappConvertPanel(props) {
      return h(CsappConvertView, Object.assign({}, props, { __panel: true }))
    }

    // Sidebar entry glyph (the sidebar owns the button, label and selected state).
    function CsappPanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M13.2 6.6 A6.4 6.4 0 1 0 13.2 17.4' }),
        h('path', { d: 'M15.5 8.4 h4.2' }),
        h('path', { d: 'M15.5 12 h4.2' }),
        h('path', { d: 'M15.5 15.6 h2.8' }),
      )
    }

    // ------------------------------------------------------------------
    // Plugin entry
    // ------------------------------------------------------------------
    function apply(ctx) {
      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'csapp-convert: dictionaries')
      }
      let t = (k) => (ZH[k] !== undefined ? ZH[k] : k)
      if (ctx.locale && typeof ctx.locale.bind === 'function') {
        const bound = ctx.locale.bind(NS)
        t = (k) => { const s = bound(k); return s === undefined ? k : s }
      }
      layoutCtx = ctx

      // 1) A tab in the Conversation header: 对话 / C ⇄ 汇编 / 轨迹.
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'csapp-convert',
        order: 5,
        locale: NS,
        label: () => t('tab'),
      }, CsappConvertView))

      // 2) A sidebar entry (left column, under the built-in panels) opening the
      //    same view as a full centre-column panel.
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      }, CsappConvertPanel))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 40,
        locale: NS,
        label: () => t('panel'),
      }, CsappPanelIcon))
    }

    exports.apply = apply
    exports.inject = ['slots', 'locale']
    return module.exports
  },
})
