# C ⇄ 汇编复习插件（dsh-csapp-convert）

![界面预览](docs/preview.svg)

## 前言

给 DeepSeek Harness（DSH）写的一个复习小插件，对应《计算机系统基础》（袁春风 第 3 版）第 3、4 章。

起因挺简单：期末复习时想看看课本例题的 C 编译出来是什么汇编，本机 gcc 的输出却全是 `pushq %rbp`、`movq %rsp, %rbp` 这类脚手架，跟卷子上写的对不上；反过来，卷子给一段汇编让你写出 C，逐条翻书又太慢。于是写了这个小工具：C 和 x86-64 AT&T 汇编互转，加上逐条讲解。

三个功能：

1. **C → 汇编**：调本机 gcc（`-Og -S -masm=att`）编译，输出 AT&T 汇编和 `objdump -d` 机器码。语句片段按卷子习惯把变量绑到 `a→%eax, b→%ebx, c→%ecx, d→%edx`，不出栈帧、不出 push/pop。
2. **汇编 → C**：纯 JS 的转换器。跳过栈脚手架，`-4(%rbp)` 变成 C 局部变量，`cmp + jcc` 还原成 if/else，回跳还原成 while。
3. **讲解**：每条指令一句中文说明，标出寄存器对应哪个变量，并附考点提示（`cmp` 顺序、`inc/dec` 不改 CF、`lea` 不访存这些）。

## 装

在 DSH 的插件管理里安装本地 bundle，路径选这个文件夹。装完后面板列表里会出现 **C ⇄ 汇编复习**。不想用了禁用或移除即可，不会动别的东西。

## 用

三个入口：

- **左侧栏**：面板列表里的「C ⇄ 汇编复习」，点开是整栏面板，左上角有「← 返回对话」。
- **会话视图标签**：会话顶上 `对话` / `轨迹` 旁边多了个「C ⇄ 汇编」。
- **直接跟助手说**：助手会调 `csapp_convert` 工具，`action` 是 `to_asm` / `to_c` / `explain`。

左边贴代码，`Ctrl + Enter` 出结果。C→汇编能开关「指令讲解」「伪指令」、展开 objdump 机器码；汇编→C 给还原的 C、回译验证徽章（把还原的 C 再编译一次，跟原汇编比对指令序列）和逐条「指令 → C」对照。

## 效果长这样

```c
int a, b;
if (a >= b)
    b = 0;
```

```asm
cmpl %ebx, %eax
jl   .L2
movl $0, %ebx
.L2:
ret
```

有 `if` 的片段还会多给一份 cmov 无分支版本：

```asm
cmpl %ebx, %eax
movl $0, %eax
cmovge %eax, %ebx
ret
```

反过来，`cmpl %ebx, %eax / jl .L2 / movl $0, %ebx / .L2:` 还原成：

```c
int f(int a, int b)
{
    if (a >= b) {
        b = 0;
    }
}
```

讲解的样子（每条后面标出寄存器对应的变量）：

```
cmpl %ebx, %eax  —  比较：按 寄存器 %ebx 与 寄存器 %eax 的差（%eax − %ebx）设置条件码……
                    【%ebx ↔ 变量 b，%eax ↔ 变量 a】
```

## 几个实现上的选择

- **语句片段怎么编**：`int a,b; if(a>=b) b=0;` 在文件作用域里编不过，所以包进函数里编。变量用 `register int a asm("eax")` 绑到寄存器，加 `-fcall-used-rbx` 去掉 push/pop，再用一条空的 `__asm__ volatile` 把写过的变量钉住，免被 `-Og` 当死代码删掉。绑不上寄存器的（数组、取地址等）退回「变量当形参」版，最后才退 `-O0`。
- **cmov 备选**：同一段 C 再用 `-fif-conversion -fno-if-conversion2` 编一遍，真出现 `cmov` 才附上。
- **变量名哪来的**：C→汇编时用 `gcc -fverbose-asm` 再编一次，读它写在指令后的 `# 变量名` 注释，所以完整函数能标出 `i`、`n`、`s` 这种真实名字；没源码时退回 `a→%eax` 那套。
- **goto 怎么变 if/while**：先老实生成 goto 版（一定对），再跑一遍结构化后处理，改完检查括号配平和有没有残留 label/goto，不合法就退回 goto 版。像二分查找那种跳转交错的，直接保留 goto。
- **Windows 的坑**：MinGW 默认 Windows 调用约定，插件启动时会探一下 `-mabi=sysv` 能不能用，能用就加上，才跟课本的 System V（rdi/rsi/rdx/rcx/r8/r9）一致。

## 限制

- 只支持 AT&T 语法；贴 Intel 语法会提示改。
- 不处理浮点/SSE、`%rip` 寻址、switch 跳转表、函数指针（间接 `jmp`/`call`），遇到会给明确原因。逐条讲解照样能用。
- 还原出的 C 是「寄存器级等价」的教学写法，不是 Ghidra 那种高级 C。
- 输入上限 20000 字符。只在 Windows + MSYS2 gcc 16.2 下测过。

## 依赖

- **C → 汇编**：本机要有 GNU gcc（`CSAPP_GCC` → 常见 MSYS2/MinGW 路径 → PATH）。界面右上角有徽章显示 gcc 找没找到。
- **汇编 → C、讲解**：纯 JS，无外部依赖；有 gcc 时多做一步回译验证。
- DSH 版本 `^0.3.0-rc.3`。

## 目录

```
csapp-convert/
├── lib/
│   ├── index.js       Host 半：HTTP 路由 + csapp_convert 工具
│   ├── engine.js      工具链探测、gcc 编译、objdump、回译验证、片段包装
│   ├── asm-to-c.js    汇编 → C 转换器（含结构化后处理）
│   ├── explain.js     逐条讲解 + 变量对照 + 考点提示
│   └── client.js      浏览器半：侧边栏入口、会话视图、渲染
├── locale/  docs/     文案、预览图
├── cordis.patch.yml   插件注册
└── package.json
```

自己复习用的，不是官方插件。哪里转错了改 `lib/` 里对应文件就行，`asm-to-c.js` 和 `explain.js` 都是纯函数，比较好调。
