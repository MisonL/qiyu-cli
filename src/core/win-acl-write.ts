/**
 * Windows 凭证写序的**通道骨架**（0.2.4 切片 2，Task 1）。
 *
 * 句柄不能跨进程传给 Node，所以写序 ⓪–⑥ 整体跑在一个 PowerShell 进程里：
 * Node 用 `-EncodedCommand` 启动，secret 只经 **stdin** 传入（绝不出现在命令行参数、
 * 环境变量、脚本源码或日志里）；PowerShell 以 JSON 从 stdout 回一条结果记录，
 * Node 只做决策和错误渲染。本任务只有通道，**没有副作用**：脚本的 ⓪–⑥ 段由
 * Task 2–5 填充，真实入口接入在 Task 6。
 *
 * ⚠️ 脚本源码必须纯 ASCII：PowerShell 5 按 ANSI 解码无 BOM UTF-8，中文注释会吞行
 * （真机实测），所以这里注释全英文，中文只出现在本 TS 文件的注释里。
 */
import { spawn } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import {
  evaluateDirectoryAcl, evaluateParentAcl, isWellFormedSid, parentProblem, parseAclSnapshot,
  type AclProblem, type TokenSnapshot,
} from './win-acl.js'
import { pickSafeEnv, powershellPath, tempGuardPs } from './win-env.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type Stage =
  | 'probe'
  | 'create-tmp'
  | 'verify-tmp'
  | 'write-secret'
  | 'close'
  | 'check-reparse'
  | 'replace'
  | 'verify-target'
  | 'done'

export interface WriteScriptResult {
  ok: boolean
  stage: Stage
  problem?: string
  /** 本次探到的当前用户 SID（非秘密；上层用它比对归属与重建 ACL）。 */
  selfSid?: string
  /** 脚本相关路径（tmp 或目标）；不含 secret。 */
  path?: string
  sddlReadback?: string
  /** 失败收尾时 tmp 是否仍残留（含 secret，ACL 受限）。 */
  tmpLeft?: boolean
  /** 载荷已发送后子进程消失/超时：目标可能已被换入，写入结果未知（Node 侧标记，不来自脚本）。 */
  outcomeUnknown?: boolean
}

export interface WritePlan {
  configPath: string
  parentDir: string
  /** tmp 的完整路径（必须与目标同目录 → 同卷，换入才成立）。Node 生成，脚本只消费。 */
  tmpPath: string
}

export const STAGES: readonly Stage[] = [
  'probe', 'create-tmp', 'verify-tmp', 'write-secret', 'close', 'check-reparse', 'replace', 'verify-target', 'done',
]

/**
 * 生成 PowerShell 写序脚本（纯函数、纯 ASCII）。
 *
 * 当前已落地 ①（Task 2）：以受限 SD 原子创建 tmp、独占持有、按**句柄**读回 SDDL。
 * ②–⑥ 由 Task 3–5 在「STAGE-BLOCK」之后逐段填充；阶段次序写在注释里，
 * 测试按出现次序查找，改名/换序都会被挡住。
 *
 * 契约（写序实现必须遵守，见计划与设计稿 §2.4a）：
 * - secret 只经 stdin 传入，绝不进 argv / env / 脚本 / 日志；
 * - 结果记录必须**单行**（`ConvertTo-Json -Compress`；PS 5.1 默认多行，Node 只认末行）；
 * - 已处理的失败**一律 exit 0** 并带上 stage/problem（非 0 退出的记录会被 Node 丢弃）。
 */
export function renderWriteScript(_plan: WritePlan): string {
  // 注释里逐行钉住写序的阶段名：测试按出现次序查找，改名/换序都会被挡住。
  const order = STAGES.map((s, i) => `# ${i + 1}. ${s}`).join('\r\n')
  return [
    '# Windows credential write-order script (Task 5: 0. probe + checkpoints).',
    '# Secret is supplied on stdin ONLY after QIYU-READY; never in argv, env, script or logs.',
    '# Path inputs: $env:QIYU_ACL_FILE (target), $env:QIYU_ACL_PARENT (dir), $env:QIYU_ACL_TMP (tmp).',
    '# Stage order (do not reorder):',
    order,
    '# Protocol: QIYU-CP <json> (wait for GO or "STOP <problem>"), QIYU-READY, QIYU-RESULT <json>.',
    '# A processed failure still exits 0; only a hard crash may exit non-zero.',
    '',
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '',
    // Add-Type 的编译产物落在 %TEMP%：目录对不可信主体可写时，对方能在编译与加载
    // 之间替换产物（真机 2026-11-28 实测 %TEMP% 可含第三方写 ACE）。守卫与读面共用
    // 一份实现（win-env.ts），拒绝时只输出固定结果行、exit 0。判不了也不放行。
    ...tempGuardPs('[Console]::Out.WriteLine(\'QIYU-RESULT {"ok":false,"stage":"probe","problem":"temp-insecure"}\')').split('\n'),
    '',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    '',
    '[StructLayout(LayoutKind.Sequential)]',
    'public struct QiyuSA { public int nLength; public IntPtr sd; public bool inherit; }',
    '[StructLayout(LayoutKind.Sequential)]',
    'public struct ACLSIZE { public uint AceCount; public uint AclBytesInUse; public uint AclBytesFree; }',
    '[StructLayout(LayoutKind.Sequential)]',
    'public struct ACEHEAD { public byte Type; public byte Flags; public ushort Size; }',
    '[StructLayout(LayoutKind.Sequential)]',
    'public struct USTR { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }',
    '[StructLayout(LayoutKind.Sequential)]',
    'public struct OATTR { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr QualityOfService; }',
    '[StructLayout(LayoutKind.Sequential)]',
    'public struct IOSB { public IntPtr Status; public IntPtr Information; }',
    '',
    'public static class QiyuWrite {',
    '  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
    '  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, out uint size);',
    '  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
    '  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint rev, uint info, out IntPtr str, out uint len);',
    '  [DllImport("advapi32.dll", SetLastError=true)]',
    '  static extern uint GetSecurityInfo(IntPtr h, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);',
    '  [DllImport("advapi32.dll")]',
    '  static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool def);',
    '  [DllImport("advapi32.dll")]',
    '  static extern bool GetSecurityDescriptorOwner(IntPtr sd, out IntPtr owner, out bool def);',
    '  [DllImport("advapi32.dll")]',
    '  static extern bool GetSecurityDescriptorControl(IntPtr sd, out ushort control, out uint rev);',
    '  [DllImport("advapi32.dll")]',
    '  static extern bool GetAclInformation(IntPtr acl, ref ACLSIZE info, uint len, int cls);',
    '  [DllImport("advapi32.dll")]',
    '  static extern bool GetAce(IntPtr acl, uint idx, out IntPtr ace);',
    '  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
    '  static extern IntPtr CreateFileW(string name, uint access, uint share, ref QiyuSA sa, uint disposition, uint flags, IntPtr template);',
    '  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
    '  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);',
    '  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
    '  static extern bool CreateDirectoryW(string path, ref QiyuSA sa);',
    '  [DllImport("ntdll.dll")]',
    '  static extern int NtOpenFile(out IntPtr h, uint access, ref OATTR oa, out IOSB iosb, uint share, uint options);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  static extern bool GetFileInformationByHandle(IntPtr h, out BY_HANDLE_FILE_INFORMATION info);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  static extern bool GetFileInformationByHandleEx(IntPtr h, int cls, byte[] buf, uint size);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  [return: MarshalAs(UnmanagedType.Bool)]',
    '  public static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  static extern bool WriteFile(IntPtr h, byte[] buf, uint len, out uint written, IntPtr ov);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  static extern bool ReadFile(IntPtr h, byte[] buf, uint len, out uint read, IntPtr ov);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  static extern bool SetFilePointerEx(IntPtr h, long dist, out long pos, uint method);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  static extern bool GetFileSizeEx(IntPtr h, out long size);',
    '  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]',
    '  [return: MarshalAs(UnmanagedType.Bool)]',
    '  public static extern bool MoveFileExW(string from, string to, uint flags);',
    '  [DllImport("kernel32.dll")]',
    '  static extern IntPtr LocalFree(IntPtr p);',
    '',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct BY_HANDLE_FILE_INFORMATION {',
    '    public uint FileAttributes, CreationTimeLow, CreationTimeHigh, LastAccessLow, LastAccessHigh, LastWriteLow, LastWriteHigh, VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;',
    '  }',
    '',
    '  // GENERIC_READ|GENERIC_WRITE|WRITE_DAC|DELETE ; FILE_SHARE_READ ; CREATE_NEW(1) ; FILE_ATTRIBUTE_NORMAL(0x80)',
    '  public static IntPtr CreateRestricted(string path, string sddl, out int err) {',
    '    IntPtr sd; uint size;',
    '    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, out size)) { err = Marshal.GetLastWin32Error(); return IntPtr.Zero; }',
    '    try {',
    '      QiyuSA sa = new QiyuSA(); sa.nLength = Marshal.SizeOf(typeof(QiyuSA)); sa.sd = sd; sa.inherit = false;',
    '      IntPtr h = CreateFileW(path, 0xC0000000u | 0x40000u | 0x10000u, 0x1u, ref sa, 1u, 0x80u, IntPtr.Zero);',
    '      err = (h == new IntPtr(-1)) ? Marshal.GetLastWin32Error() : 0;',
    '      return h;',
    '    } finally { LocalFree(sd); }',
    '  }',
    '',
    '  [DllImport("advapi32.dll", SetLastError=true)]',
    '  static extern bool GetTokenInformation(IntPtr h, int cls, IntPtr buf, int len, out int ret);',
    '  [DllImport("advapi32.dll", SetLastError=true)]',
    '  static extern bool OpenProcessToken(IntPtr p, uint acc, out IntPtr tok);',
    '  [DllImport("kernel32.dll")]',
    '  static extern IntPtr GetCurrentProcess();',
    '',
    '  // Token groups with attributes as "sid;attr": a deny ACE on a group (e.g. Users) applies',
    '  // to us too, so the Node-side judgement needs the real group list.',
    '  // Restricted SIDs (TokenRestrictedSids = 11) change access-check semantics; the read face',
    '  // refuses to judge such a token, and so must the write face.',
    '  public static string[] GroupList() { bool ok; return SidsOf(2, out ok); }',
    '  // ok distinguishes "query failed" from "confirmed empty": an empty restricted list is normal,',
    '  // so a failed query must not be read as "no restricted SIDs" (that would grant a pass).',
    '  public static string[] RestrictedList(out bool ok) { return SidsOf(11, out ok); }',
    '  static string[] SidsOf(int cls, out bool ok) {',
    '    ok = false;',
    '    IntPtr tok;',
    '    if (!OpenProcessToken(GetCurrentProcess(), 0x8, out tok)) return new string[0];',
    '    try {',
    '      int len = 0;',
    '      GetTokenInformation(tok, cls, IntPtr.Zero, 0, out len);',
    '      if (len == 0) return new string[0];',
    '      IntPtr buf = Marshal.AllocHGlobal(len);',
    '      try {',
    '        int got;',
    '        if (!GetTokenInformation(tok, cls, buf, len, out got)) return new string[0];',
    '        int count = Marshal.ReadInt32(buf);',
    '        int off = IntPtr.Size == 8 ? 8 : 4;',
    '        int structSize = IntPtr.Size == 8 ? 16 : 8;',
    '        System.Collections.Generic.List<string> list = new System.Collections.Generic.List<string>();',
    '        for (int i = 0; i < count; i++) {',
    '          IntPtr sidPtr = Marshal.ReadIntPtr(IntPtr.Add(buf, off + i * structSize));',
    '          int attr = Marshal.ReadInt32(IntPtr.Add(buf, off + i * structSize + IntPtr.Size));',
    '          // Attributes are 32-bit flags; SE_GROUP_LOGON_ID is 0xC0000000 and would read as a negative int.',
    '          list.Add(new System.Security.Principal.SecurityIdentifier(sidPtr).Value + ";" + ((uint)attr).ToString());',
    '        }',
    '        ok = true;',
    '        return list.ToArray();',
    '      } finally { Marshal.FreeHGlobal(buf); }',
    '    } finally { CloseHandle(tok); }',
    '  }',
    '',
    '  // Directory handle for INSPECTION only: FILE_LIST_DIRECTORY|FILE_TRAVERSE|READ_ATTRIBUTES|',
    '  // READ_CONTROL. Requesting FILE_ADD_FILE would ask for write access, so a directory we are',
    '  // merely judging would fail to open with access-denied and be misreported as an IO error.',
    '  // share READ|WRITE, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.',
    '  public static IntPtr OpenDir(string path, out int err) {',
    '    IntPtr h = CreateFileW(path, 0x1u | 0x20u | 0x80u | 0x20000u, 0x3u, IntPtr.Zero, 3u, 0x02200000u, IntPtr.Zero);',
    '    err = (h == new IntPtr(-1)) ? Marshal.GetLastWin32Error() : 0;',
    '    return h;',
    '  }',
    '',
    '  // FILE_READ_DATA|FILE_READ_ATTRIBUTES|READ_CONTROL ; share READ only (nobody may open the',
    '  // replacement for write/delete while we read its identity and ACL) ; OPEN_EXISTING.',
    '  // OPEN_REPARSE_POINT: without it the open follows a junction/symlink and we would verify',
    '  // the link TARGET, not the object sitting at the path we are about to trust.',
    '  public static IntPtr OpenFile(string path, out int err) {',
    '    IntPtr h = CreateFileW(path, 0x1u | 0x80u | 0x20000u, 0x1u, IntPtr.Zero, 3u, 0x80u | 0x200000u, IntPtr.Zero);',
    '    err = (h == new IntPtr(-1)) ? Marshal.GetLastWin32Error() : 0;',
    '    return h;',
    '  }',
    '',
    '  public static int CreateDir(string path, string sddl) {',
    '    IntPtr sd; uint size;',
    '    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, out size)) return Marshal.GetLastWin32Error();',
    '    try {',
    '      QiyuSA sa = new QiyuSA(); sa.nLength = Marshal.SizeOf(typeof(QiyuSA)); sa.sd = sd; sa.inherit = false;',
    '      if (CreateDirectoryW(path, ref sa)) return 0;',
    '      return Marshal.GetLastWin32Error();',
    '    } finally { LocalFree(sd); }',
    '  }',
    '',
    '  // Relative open of one child directory name under a directory handle (no SYNC flag: it requires SYNCHRONIZE).',
    '  public static IntPtr OpenChildDir(IntPtr root, string name, out int err) {',
    '    IntPtr nb = Marshal.StringToHGlobalUni(name);',
    '    IntPtr sb = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(USTR)));',
    '    try {',
    '      USTR us; us.Length = (ushort)(name.Length * 2); us.MaximumLength = (ushort)((name.Length + 1) * 2); us.Buffer = nb;',
    '      Marshal.StructureToPtr(us, sb, false);',
    '      OATTR oa; oa.Length = Marshal.SizeOf(typeof(OATTR)); oa.RootDirectory = root; oa.ObjectName = sb;',
    '      oa.Attributes = 0x40u; oa.SecurityDescriptor = IntPtr.Zero; oa.QualityOfService = IntPtr.Zero;',
    '      IOSB iosb; IntPtr h;',
    '      int st = NtOpenFile(out h, 0x1u | 0x2u | 0x80u | 0x20000u, ref oa, out iosb, 0x7u, 0x00200001u);',
    '      err = st;',
    '      return st == 0 ? h : IntPtr.Zero;',
    '    } finally { Marshal.FreeHGlobal(sb); Marshal.FreeHGlobal(nb); }',
    '  }',
    '',
    '  // Read-only relative open of one child FILE: the holder shares READ only, so requesting',
    '  // write access would fail with a sharing violation. FILE_OPEN_REPARSE_POINT | NON_DIRECTORY.',
    '  public static IntPtr OpenChildFile(IntPtr root, string name, out int err) {',
    '    IntPtr nb = Marshal.StringToHGlobalUni(name);',
    '    IntPtr sb = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(USTR)));',
    '    try {',
    '      USTR us; us.Length = (ushort)(name.Length * 2); us.MaximumLength = (ushort)((name.Length + 1) * 2); us.Buffer = nb;',
    '      Marshal.StructureToPtr(us, sb, false);',
    '      OATTR oa; oa.Length = Marshal.SizeOf(typeof(OATTR)); oa.RootDirectory = root; oa.ObjectName = sb;',
    '      oa.Attributes = 0x40u; oa.SecurityDescriptor = IntPtr.Zero; oa.QualityOfService = IntPtr.Zero;',
    '      IOSB iosb; IntPtr h;',
    '      int st = NtOpenFile(out h, 0x80u | 0x20000u, ref oa, out iosb, 0x7u, 0x00200040u);',
    '      err = st;',
    '      return st == 0 ? h : IntPtr.Zero;',
    '    } finally { Marshal.FreeHGlobal(sb); Marshal.FreeHGlobal(nb); }',
    '  }',
    '',
    '  public static string Identity(IntPtr h) {',
    '    BY_HANDLE_FILE_INFORMATION i;',
    '    if (!GetFileInformationByHandle(h, out i)) return "";',
    '    return i.VolumeSerialNumber.ToString("x8") + ":" + i.FileIndexHigh.ToString("x8") + i.FileIndexLow.ToString("x8");',
    '  }',
    '',
    '  public static int IsReparse(IntPtr h) {',
    '    byte[] buf = new byte[8];',
    '    if (!GetFileInformationByHandleEx(h, 9, buf, 8)) return -1;',
    '    return (BitConverter.ToUInt32(buf, 0) & 0x400u) != 0 ? 1 : 0;',
    '  }',
    '',
    '  // SE_FILE_OBJECT=1, OWNER|GROUP|DACL=7',
    '  public static string SddlFromHandle(IntPtr h) {',
    '    IntPtr o, g, d, s, sd;',
    '    uint rc = GetSecurityInfo(h, 1, 7, out o, out g, out d, out s, out sd);',
    '    if (rc != 0) return "";',
    '    try { return SddlCore(sd); } finally { LocalFree(sd); }',
    '  }',
    '',
    '  static string SddlCore(IntPtr sd) {',
    '    IntPtr str; uint len;',
    '    if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 7, out str, out len)) return "";',
    '    try { return Marshal.PtrToStringUni(str); } finally { LocalFree(str); }',
    '  }',
    '',
    '  // Canonical DACL text (control flags + ACE list). The AI (auto-inherited) flag is dropped:',
    '  // some flows read back "D:PAI(...)" even though the DACL we set is protected, and AI only',
    '  // records that inheritance processing ran, not which access is granted. Every other',
    '  // difference (extra ACE, wider mask, missing P) changes the text.',
    '  static string DaclText(IntPtr sd) {',
    '    string all = SddlCore(sd);',
    '    int i = all.IndexOf("D:");',
    '    if (i < 0) return "";',
    '    string rest = all.Substring(i + 2);',
    '    int p = rest.IndexOf("(");',
    '    if (p < 0) return "D:" + rest;',
    '    return "D:" + rest.Substring(0, p).Replace("AI", "") + rest.Substring(p);',
    '  }',
    '',
    '  // Structured recipe check: render the REQUESTED SDDL and the handle SD through the same',
    '  // API and require owner equality plus DACL-text equality. String "Contains" on a whole',
    '  // SDDL would accept extra ACEs (e.g. an allow for another SID) and mask formatting',
    '  // differences; text equality covers ACE count, order, mask and the protected flag.',
    '  // Returns "" on success, otherwise owner|dacl|prepare|read.',
    '  public static string RecipeProblem(IntPtr h, string sddl) {',
    '    IntPtr want; uint size;',
    '    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out want, out size)) return "prepare";',
    '    try {',
    '      IntPtr o, g, d, s, sd;',
    '      uint rc = GetSecurityInfo(h, 1, 7, out o, out g, out d, out s, out sd);',
    '      if (rc != 0) return "read";',
    '      try {',
    '        IntPtr wo; bool wdef;',
    '        if (!GetSecurityDescriptorOwner(want, out wo, out wdef) || wo == IntPtr.Zero) return "prepare";',
    '        string wantOwner = new System.Security.Principal.SecurityIdentifier(wo).Value;',
    '        string gotOwner = (o == IntPtr.Zero) ? "" : new System.Security.Principal.SecurityIdentifier(o).Value;',
    '        if (gotOwner != wantOwner) return "owner";',
    '        string wantDacl = DaclText(want);',
    '        string gotDacl = DaclText(sd);',
    '        if (wantDacl == "" || gotDacl == "") return "dacl";',
    '        return gotDacl == wantDacl ? "" : "dacl";',
    '      } finally { LocalFree(sd); }',
    '    } finally { LocalFree(want); }',
    '  }',
    '',
    '  // Structured ACL for Node-side evaluation: owner, protected flag, ACE list.',
    '  // Object/callback ACEs are reported as cls "unsupported" so Node can fail closed.',
    '  public static string AclJson(IntPtr h) {',
    '    IntPtr o, g, d, s, sd;',
    '    uint rc = GetSecurityInfo(h, 1, 7, out o, out g, out d, out s, out sd);',
    '    if (rc != 0) return null;',
    '    try {',
    '      string owner = (o == IntPtr.Zero) ? "" : new System.Security.Principal.SecurityIdentifier(o).Value;',
    '      ushort control; uint rev;',
    '      GetSecurityDescriptorControl(sd, out control, out rev);',
    '      bool isProtected = (control & 0x1000u) != 0; // SE_DACL_PROTECTED',
    '      bool present; IntPtr dacl; bool def;',
    '      if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out def)) return null;',
    '      var sb = new StringBuilder();',
    '      sb.Append("{\\"sddl\\":\\"").Append(SddlFromHandle(h).Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"")).Append("\\",\\"daclProtected\\":").Append(isProtected ? "true" : "false");',
    '      sb.Append(",\\"ownerSid\\":\\"").Append(owner).Append("\\",\\"aces\\":[");',
    '      if (present) {',
    '        ACLSIZE info = new ACLSIZE(); GetAclInformation(dacl, ref info, (uint)Marshal.SizeOf(typeof(ACLSIZE)), 2);',
    '        for (uint i = 0; i < info.AceCount; i++) {',
    '          IntPtr ace; if (!GetAce(dacl, i, out ace)) return null;',
    '          ACEHEAD hd = (ACEHEAD)Marshal.PtrToStructure(ace, typeof(ACEHEAD));',
    '          if (i > 0) sb.Append(",");',
    '          if (hd.Type == 0 || hd.Type == 1) {',
    '            uint mask = (uint)Marshal.ReadInt32(IntPtr.Add(ace, 4));',
    '            string sid = new System.Security.Principal.SecurityIdentifier(IntPtr.Add(ace, 8)).Value;',
    '            bool io = (hd.Flags & 0x8) != 0;',
    '            sb.Append("{\\"type\\":\\"").Append(hd.Type == 0 ? "Allow" : "Deny").Append("\\",\\"cls\\":\\"System.Security.AccessControl.FileSystemAccessRule\\",\\"sid\\":\\"").Append(sid);',
    '            sb.Append("\\",\\"mask\\":").Append(mask).Append(",\\"inheritOnly\\":").Append(io ? "true" : "false").Append("}");',
    '          } else {',
    '            sb.Append("{\\"type\\":\\"Allow\\",\\"cls\\":\\"unsupported\\",\\"sid\\":\\"\\",\\"mask\\":0,\\"inheritOnly\\":false}");',
    '          }',
    '        }',
    '      }',
    '      sb.Append("]}");',
    '      return sb.ToString();',
    '    } finally { LocalFree(sd); }',
    '  }',
    '',
    '  // Reject a reparse-point target before replacement. 1 = reparse, 0 = plain/missing, negative = undecidable.',
    '  public static int TargetIsReparse(string path) {',
    '    IntPtr h = CreateFileW(path, 0x80u, 0x7u, IntPtr.Zero, 3u, 0x02200000u, IntPtr.Zero);',
    '    if (h == new IntPtr(-1)) { int e = Marshal.GetLastWin32Error(); return e == 2 ? 0 : -e; }',
    '    try { return IsReparse(h); } finally { CloseHandle(h); }',
    '  }',
    '',
    '  public static int WriteAll(IntPtr h, byte[] b) {',
    '    long pos; SetFilePointerEx(h, 0, out pos, 0);',
    '    uint w;',
    '    if (!WriteFile(h, b, (uint)b.Length, out w, IntPtr.Zero)) return Marshal.GetLastWin32Error();',
    '    return ((int)w == b.Length) ? 0 : 1;',
    '  }',
    '',
    '  // Raw bytes, not a UTF-8 round-trip: GetString/GetBytes silently replaces invalid',
    '  // sequences, so a text compare cannot tell "same text" from "different bytes".',
    '  public static byte[] ReadAllBytes(IntPtr h) {',
    '    long size, pos;',
    '    if (!GetFileSizeEx(h, out size)) return null;',
    '    SetFilePointerEx(h, 0, out pos, 0);',
    '    byte[] buf = new byte[size];',
    '    uint read;',
    '    if (!ReadFile(h, buf, (uint)size, out read, IntPtr.Zero)) return null;',
    '    if ((long)read == size) return buf;',
    '    byte[] t = new byte[read];',
    '    Array.Copy(buf, t, read);',
    '    return t;',
    '  }',
    '}',
    '"@',
    '',
    '$result = @{ ok = $false; stage = "probe" }',
    '$qi = [IntPtr]::Zero; $ph = [IntPtr]::Zero; $rel = [IntPtr]::Zero; $h = [IntPtr]::Zero',
    '$hph = [IntPtr]::Zero; $fh = [IntPtr]::Zero; $relT = [IntPtr]::Zero; $relUp = [IntPtr]::Zero',
    '$relC = [IntPtr]::Zero; $rel2 = [IntPtr]::Zero; $relD = [IntPtr]::Zero; $hph2 = [IntPtr]::Zero',
    'function Emit([string]$line) { [Console]::Out.WriteLine($line); [Console]::Out.Flush() }',
    '# stdin is UTF-8 (the payload carries non-ASCII config text); [Console]::In would decode as OEM.',
    '$stdinReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)',
    'function ReadCtl { return $stdinReader.ReadLine() }',
    'try {',
    '  $file = $env:QIYU_ACL_FILE',
    '  $parent = $env:QIYU_ACL_PARENT',
    '  $tmp = $env:QIYU_ACL_TMP',
    '  if ([string]::IsNullOrEmpty($file) -or [string]::IsNullOrEmpty($parent) -or [string]::IsNullOrEmpty($tmp)) { $result.problem = "missing-paths"; throw "stop" }',
    '  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '  $result.selfSid = $sid',
    '  $usrGroups = [QiyuWrite]::GroupList()',
    '  if ($usrGroups.Length -eq 0) { $result.problem = "token-groups-failed"; throw "stop" }',
    '  # Empty is the normal case; a non-empty list means a restricted token whose access check',
    '  # cannot be evaluated from group membership alone (the read face refuses the same state).',
    '  $restrictedOk = $false',
    '  $usrRestricted = [QiyuWrite]::RestrictedList([ref]$restrictedOk)',
    '  if (-not $restrictedOk) { $result.problem = "restricted-unparsable"; throw "stop" }',
    '  # Explicit owner: without O: the new object takes the token default owner, which an',
    '  # elevated token may resolve to Administrators and then fail our own owner check.',
    '  $fileDacl = "D:P(A;;0x13019f;;;" + $sid + ")"',
    '  $dirDacl = "D:P(A;;FA;;;" + $sid + ")"',
    '  $fileSddl = "O:" + $sid + $fileDacl',
    '  $dirSddl = "O:" + $sid + $dirDacl',
    '',
    '  # 0. probe: bind the parent handle FIRST (hold it), read its ACL, let Node decide.',
    '  #    First login needs a second checkpoint after the directory is created (the recipe',
    '  #    of the new directory is judged then). Both checkpoints must pass before any write.',
    '  $created = $false',
    '  $createdTmp = $false',
    '  $err = 0',
    '  $up = Split-Path -Parent $parent',
    '  $ph = [QiyuWrite]::OpenDir($up, [ref]$err)',
    '  if ($ph -eq [IntPtr]::Zero -or $ph.ToInt64() -eq -1) {',
    '    # A fresh Windows account has no ~/.config: create it with the same user-only recipe',
    '    # the qiyu directory gets, then bind the handle. Real-machine e2e 2026-11-28.',
    '    if ($err -ne 2 -and $err -ne 3) { $result.problem = "parent-open-failed"; throw "stop" }',
    '    # Bind the first existing ancestor (HOME) before the first filesystem change.',
    '    # $HOME is a read-only automatic variable (rename; real-machine 2026-11-28).',
    '    $homeDir = Split-Path -Parent $up',
    '    $err = 0',
    '    $hph = [QiyuWrite]::OpenDir($homeDir, [ref]$err)',
    '    if ($hph -eq [IntPtr]::Zero -or $hph.ToInt64() -eq -1) { $result.problem = "ancestor-open-failed"; throw "stop" }',
    '    # HOME may be readable while a directory above it is writable by others (they could',
    '    # redirect or pre-create .config), so judge the nearest existing ancestor above it too.',
    '    $up2 = Split-Path -Parent $homeDir',
    '    $rpU2 = [QiyuWrite]::TargetIsReparse($up2)',
    '    if ($rpU2 -lt 0) { $result.problem = "ancestor-open-failed"; throw "stop" }',
    '    $hph2 = [QiyuWrite]::OpenDir($up2, [ref]$err)',
    '    if ($hph2 -eq [IntPtr]::Zero -or $hph2.ToInt64() -eq -1) { $result.problem = "ancestor-open-failed"; throw "stop" }',
    '    $rpUP = [QiyuWrite]::IsReparse($hph2)',
    '    if ($rpUP -lt 0) { $result.problem = "reparse-check-failed"; throw "stop" }',
    '    if ($rpUP -eq 1) { $result.problem = "ancestor-is-reparse"; throw "stop" }',
    '    $homeAcl = [QiyuWrite]::AclJson($hph)',
    '    if ([string]::IsNullOrEmpty($homeAcl)) { $result.problem = "ancestor-unparsable"; throw "stop" }',
    '    # Judge the existing ancestor BEFORE the first filesystem change: a STOP here must',
    '    # leave .config absent, or a retry would skip this very check.',
    '    $rpA = [QiyuWrite]::IsReparse($hph)',
    '    if ($rpA -lt 0) { $result.problem = "reparse-check-failed"; throw "stop" }',
    '    if ($rpA -eq 1) { $result.problem = "ancestor-is-reparse"; throw "stop" }',
    '    # UP2 is script-side only: it must not be a reparse point, but its ACL is not sent',
    '    # (no Node judgement consumes it - a declared-but-unread field would be a false promise).',
    '    $ca = @{ stage = "probe"; phase = "ancestor"; selfSid = $sid; created = $false; home = $homeAcl; groups = $usrGroups; restricted = $usrRestricted }',
    '    Emit ("QIYU-CP " + ($ca | ConvertTo-Json -Compress -Depth 6))',
    '    $ra = ReadCtl',
    '    if ($null -eq $ra) { $result.problem = "no-decision"; throw "stop" }',
    '    if ($ra -ne "GO") {',
    '      $result.problem = if ($ra.StartsWith("STOP ") -and $ra.Length -gt 5) { $ra.Substring(5) } else { "unexpected-reply" }',
    '      throw "stop"',
    '    }',
    '    # The ancestor judgement above is only valid for the ACL it read; re-read it right',
    '    # before the first filesystem change and stop if it changed in between.',
    '    if (([QiyuWrite]::AclJson($hph)) -cne [string]$homeAcl) { $result.problem = "ancestor-acl-changed"; throw "stop" }',
    '    $pcerr = [QiyuWrite]::CreateDir($up, $dirSddl)',
    '    if ($pcerr -ne 0) { $result.problem = "parent-create-failed"; throw "stop" }',
    '    $err = 0',
    '    $ph = [QiyuWrite]::OpenDir($up, [ref]$err)',
    '    if ($ph -eq [IntPtr]::Zero -or $ph.ToInt64() -eq -1) { $result.problem = "parent-open-failed"; throw "stop" }',
    '    $relUp = [QiyuWrite]::OpenChildDir($hph, (Split-Path -Leaf $up), [ref]$err)',
    '    $idUp = if ($relUp -eq [IntPtr]::Zero) { "" } else { [QiyuWrite]::Identity($relUp) }',
    '    $idUpH = [QiyuWrite]::Identity($ph)',
    '    if ($relUp -ne [IntPtr]::Zero) { [QiyuWrite]::CloseHandle($relUp) | Out-Null; $relUp = [IntPtr]::Zero }',
    '    if ($idUp -eq "" -or $idUpH -eq "") { $result.problem = "ancestor-identity-failed"; throw "stop" }',
    '    if ($idUp -ne $idUpH) { $result.problem = "ancestor-identity-mismatch"; throw "stop" }',
    '    $rpUp = [QiyuWrite]::IsReparse($ph)',
    '    if ($rpUp -lt 0) { $result.problem = "reparse-check-failed"; throw "stop" }',
    '    if ($rpUp -eq 1) { $result.problem = "ancestor-is-reparse"; throw "stop" }',
    '  }',
    '  $leaf = Split-Path -Leaf $parent',
    '  $qi = [QiyuWrite]::OpenDir($parent, [ref]$err)',
    '  if ($qi -eq [IntPtr]::Zero -or $qi.ToInt64() -eq -1) {',
    '    if ($err -ne 2 -and $err -ne 3) { $result.problem = "dir-open-failed"; throw "stop" }',
    '    $created = $true',
    '  }',
    '  # A junction as ~/.config would redirect every child path we later create; check it',
    '  # BEFORE creating qiyu (the first-login branch already rejected its own reparse case).',
    '  $rpPh = [QiyuWrite]::IsReparse($ph)',
    '  if ($rpPh -lt 0) { $result.problem = "reparse-check-failed"; throw "stop" }',
    '  if ($rpPh -eq 1) { $result.problem = "parent-is-reparse"; throw "stop" }',
    '  $parentAcl = [QiyuWrite]::AclJson($ph)',
    '  if ([string]::IsNullOrEmpty($parentAcl)) { $result.problem = "parent-unparsable"; throw "stop" }',
    '  $cp1 = @{ stage = "probe"; phase = "parent"; selfSid = $sid; created = $created; groups = $usrGroups; restricted = $usrRestricted }',
    '  $cp1.parent = $parentAcl',
    '  if (-not [string]::IsNullOrEmpty($homeAcl)) { $cp1.home = $homeAcl }',
    '  $qiyuAcl = ""',
    '  if (-not $created) {',
    '    $rel = [QiyuWrite]::OpenChildDir($ph, $leaf, [ref]$err)',
    '    $idRel = if ($rel -eq [IntPtr]::Zero) { "" } else { [QiyuWrite]::Identity($rel) }',
    '    $idQ = [QiyuWrite]::Identity($qi)',
    '    if ($idRel -eq "" -or $idQ -eq "") { $result.problem = "identity-failed"; throw "stop" }',
    '    $cp1.identityMatch = ($idRel -eq $idQ)',
    '    $rp = [QiyuWrite]::IsReparse($qi)',
    '    if ($rp -lt 0) { $result.problem = "reparse-check-failed"; throw "stop" }',
    '    $cp1.reparse = ($rp -eq 1)',
    '    $qiyuAcl = [QiyuWrite]::AclJson($qi)',
    '    if ([string]::IsNullOrEmpty($qiyuAcl)) { $result.problem = "dir-unparsable"; throw "stop" }',
    '    $cp1.qiyu = $qiyuAcl',
    '  }',
    '  Emit ("QIYU-CP " + ($cp1 | ConvertTo-Json -Compress -Depth 6))',
    '  $reply = ReadCtl',
    '  if ($null -eq $reply) { $result.problem = "no-decision"; throw "stop" }',
    '  if ($reply -ne "GO") {',
    '    # Never echo an unexpected reply: a caller that already sent the payload would',
    '    # otherwise get the secret copied into the error text.',
    '    $result.problem = if ($reply.StartsWith("STOP ") -and $reply.Length -gt 5) { $reply.Substring(5) } else { "unexpected-reply" }',
    '    throw "stop"',
    '  }',
    '  if ($created) {',
    '    $cerr = [QiyuWrite]::CreateDir($parent, $dirSddl)',
    '    if ($cerr -ne 0) { $result.problem = "dir-create-failed"; throw "stop" }',
    '    $err = 0',
    '    $qi = [QiyuWrite]::OpenDir($parent, [ref]$err)',
    '    if ($qi -eq [IntPtr]::Zero -or $qi.ToInt64() -eq -1) { $result.problem = "dir-open-failed"; throw "stop" }',
    '    $rel2 = [QiyuWrite]::OpenChildDir($ph, $leaf, [ref]$err)',
    '    $cp2 = @{ stage = "probe"; phase = "created"; selfSid = $sid; created = $true; groups = $usrGroups; restricted = $usrRestricted }',
    '    $idRel2 = if ($rel2 -eq [IntPtr]::Zero) { "" } else { [QiyuWrite]::Identity($rel2) }',
    '    $idQ2 = [QiyuWrite]::Identity($qi)',
    '    if ($idRel2 -eq "" -or $idQ2 -eq "") { $result.problem = "identity-failed"; throw "stop" }',
    '    if ($rel2 -ne [IntPtr]::Zero) { [QiyuWrite]::CloseHandle($rel2) | Out-Null; $rel2 = [IntPtr]::Zero }',
    '    $cp2.identityMatch = ($idRel2 -eq $idQ2)',
    '    $rp2 = [QiyuWrite]::IsReparse($qi)',
    '    if ($rp2 -lt 0) { $result.problem = "reparse-check-failed"; throw "stop" }',
    '    $cp2.reparse = ($rp2 -eq 1)',
    '    $qiyuAcl = [QiyuWrite]::AclJson($qi)',
    '    if ([string]::IsNullOrEmpty($qiyuAcl)) { $result.problem = "dir-unparsable"; throw "stop" }',
    '    $cp2.qiyu = $qiyuAcl',
    '    Emit ("QIYU-CP " + ($cp2 | ConvertTo-Json -Compress -Depth 6))',
    '    $reply2 = ReadCtl',
    '    if ($null -eq $reply2) { $result.problem = "no-decision"; throw "stop" }',
    '    if ($reply2 -ne "GO") {',
    '      $result.problem = if ($reply2.StartsWith("STOP ") -and $reply2.Length -gt 5) { $reply2.Substring(5) } else { "unexpected-reply" }',
    '      throw "stop"',
    '    }',
    '  }',
    '',
    '  $result.stage = "create-tmp"',
    '  $err = 0',
    '  $h = [QiyuWrite]::CreateRestricted($tmp, $fileSddl, [ref]$err)',
    '  if ($h -eq [IntPtr]::Zero -or $h.ToInt64() -eq -1) {',
    '    $result.problem = if ($err -eq 80 -or $err -eq 183) { "already-exists" } else { "create-failed" }',
    '    throw "stop"',
    '  }',
    '  $createdTmp = $true',
    '  $tmpId = [QiyuWrite]::Identity($h)',
    '  # Absolute-path resolution could be redirected by an ancestor swap; bind the tmp to the',
    '  # approved qiyu handle by opening it relative to that handle and comparing identity.',
    '  $relT = [QiyuWrite]::OpenChildFile($qi, (Split-Path -Leaf $tmp), [ref]$err)',
    '  $idRelT = if ($relT -eq [IntPtr]::Zero) { "" } else { [QiyuWrite]::Identity($relT) }',
    '  if ($idRelT -eq "" -or $idRelT -ne $tmpId) { $result.problem = "tmp-identity-mismatch"; throw "stop" }',
    '  $result.path = $tmp',
    '  $result.sddlReadback = [QiyuWrite]::SddlFromHandle($h)',
    '',
    '  # verify-tmp: the handle must carry exactly the requested owner and DACL (structured',
    '  # comparison, see RecipeProblem - a substring check would accept extra ACEs).',
    '  $result.stage = "verify-tmp"',
    '  if (([QiyuWrite]::RecipeProblem($h, $fileSddl)) -ne "") { $result.problem = "sddl-mismatch"; throw "stop" }',
    '',
    '  # Re-read both judged directories right before the secret is requested: the judgement is',
    '  # only valid for the ACL it read, and the protocol round-trip gives an attacker time to',
    '  # widen it. (Residual window after this point is documented, not claimed closed.)',
    '  if (([QiyuWrite]::AclJson($ph)) -cne [string]$parentAcl) { $result.problem = "parent-acl-changed"; throw "stop" }',
    '  if (([QiyuWrite]::AclJson($qi)) -cne [string]$qiyuAcl) { $result.problem = "qiyu-acl-changed"; throw "stop" }',
    '',
    '  $result.stage = "write-secret"',
    '  Emit "QIYU-READY"',
    '  $payloadText = ReadCtl',
    '  if ($null -eq $payloadText) { $result.problem = "missing-payload"; throw "stop" }',
    '  $payload = $payloadText | ConvertFrom-Json',
    '  if ([string]::IsNullOrEmpty([string]$payload.config)) { $result.problem = "missing-payload"; throw "stop" }',
    '  $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$payload.config)',
    '  $wrc = [QiyuWrite]::WriteAll($h, $bytes)',
    '  if ($wrc -ne 0) { $result.problem = "write-failed"; throw "stop" }',
    '  $back = [QiyuWrite]::ReadAllBytes($h)',
    '  if ($null -eq $back) { $result.problem = "readback-mismatch"; throw "stop" }',
    '  # Base64 of the raw bytes: a UTF-8 text round-trip replaces invalid sequences, so a text',
    '  # compare cannot tell "same text" from "different bytes". (-ceq: case-sensitive bytes.)',
    '  if (([Convert]::ToBase64String($back)) -cne ([Convert]::ToBase64String($bytes))) { $result.problem = "readback-mismatch"; throw "stop" }',
    '  $result.ok = $true',
    '',
    '  # close',
    '  $result.stage = "close"',
    '  $closed = [QiyuWrite]::CloseHandle($h)',
    '  $h = [IntPtr]::Zero',
    '  if (-not $closed) { $result.ok = $false; $result.problem = "close-failed"; throw "stop" }',
    '  # The absolute $tmp path is only trustworthy while no ancestor was swapped after creation:',
    '  # re-open the tmp relative to the approved qiyu handle and compare identity before renaming.',
    '  $err = 0',
    '  $relC = [QiyuWrite]::OpenChildFile($qi, (Split-Path -Leaf $tmp), [ref]$err)',
    '  $idRelC = if ($relC -eq [IntPtr]::Zero) { "" } else { [QiyuWrite]::Identity($relC) }',
    '  if ($relC -ne [IntPtr]::Zero) { [QiyuWrite]::CloseHandle($relC) | Out-Null; $relC = [IntPtr]::Zero }',
    '  if ($idRelC -eq "" -or $idRelC -ne $tmpId) { $result.ok = $false; $result.problem = "tmp-identity-mismatch"; throw "stop" }',
    '',
    '  # check-reparse: the replacement target must not be a reparse point.',
    '  $result.stage = "check-reparse"',
    '  $tattr = [QiyuWrite]::TargetIsReparse($file)',
    '  if ($tattr -lt 0) { $result.ok = $false; $result.problem = "reparse-check-failed"; throw "stop" }',
    '  if ($tattr -eq 1) { $result.ok = $false; $result.problem = "target-is-reparse"; throw "stop" }',
    '',
    '  # replace',
    '  $result.stage = "replace"',
    '  $repOk = [QiyuWrite]::MoveFileExW($tmp, $file, [uint32]1)',
    '  if (-not $repOk) {',
    '    $result.ok = $false',
    '    # 5 = ERROR_ACCESS_DENIED. Two common causes: the target DACL lacks DELETE (and the',
    '    # directory lacks FILE_DELETE_CHILD), or the target carries the read-only attribute',
    '    # (a read-only file cannot be a replacement target). Both are causes the user must',
    '    # inspect on the target itself - not a busy/non-regular-file one.',
    '    $result.problem = if ([System.Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq 5) { "replace-denied" } else { "replace-failed" }',
    '    throw "stop"',
    '  }',
    '  $createdTmp = $false',
    '',
    '  # verify-target',
    '  $result.stage = "verify-target"',
    '  $err = 0',
    '  $fh = [QiyuWrite]::OpenFile($file, [ref]$err)',
    '  if ($fh -eq [IntPtr]::Zero -or $fh.ToInt64() -eq -1) { $result.ok = $false; $result.problem = "target-open-failed"; throw "stop" }',
    '  if ([string]::IsNullOrEmpty($tmpId) -or [QiyuWrite]::Identity($fh) -ne $tmpId) { $result.ok = $false; $result.problem = "target-identity-mismatch"; throw "stop" }',
    '  $r = [QiyuWrite]::RecipeProblem($fh, $fileSddl)',
    '  if ($r -eq "owner") { $result.ok = $false; $result.problem = "target-owner-mismatch"; throw "stop" }',
    '  if ($r -ne "") { $result.ok = $false; $result.problem = "target-sddl-mismatch"; throw "stop" }',
    '  $result.stage = "done"',
    '} catch {',
    '  $result.ok = $false',
    '  if (-not $result.ContainsKey("problem")) { $result.problem = "script-error" }',
    '} finally {',
    '  # A failed run must not leave the secret in the tmp file. Delete it only if it is still OUR',
    '  # file: resolve it relative to the approved qiyu handle and compare identity first, so an',
    '  # ancestor swap cannot make us delete a same-named file that belongs to someone else.',
    '  # This block must run BEFORE the handle sweep below - it needs $qi open.',
    '  if ($createdTmp -and $result.stage -cne "done") {',
    '    $del = $false',
    '    $errD = 0',
    '    $relD = [QiyuWrite]::OpenChildFile($qi, (Split-Path -Leaf $tmp), [ref]$errD)',
    '    if ($relD -ne [IntPtr]::Zero) {',
    '      try { $del = ([QiyuWrite]::Identity($relD) -eq $tmpId) } catch { $del = $false }',
    '      [QiyuWrite]::CloseHandle($relD) | Out-Null; $relD = [IntPtr]::Zero',
    '    }',
    '    if ($del) { try { [System.IO.File]::Delete($tmp) } catch { } }',
    '    # $true when the tmp could not be resolved back to our file: the secret may still remain.',
    '    $result.tmpLeft = if ($del) { [System.IO.File]::Exists($tmp) } else { $true }',
    '  }',
    '  # $h was closed explicitly above; zero it so a recycled handle value is never closed twice',
    '  # (closing a stale numeric handle can close an unrelated handle in this process).',
    '  $h = [IntPtr]::Zero',
    '  foreach ($hh in @($fh, $relC, $relD, $qi, $rel, $rel2, $relT, $relUp, $ph, $hph, $hph2)) { if ($hh -ne [IntPtr]::Zero) { [QiyuWrite]::CloseHandle($hh) | Out-Null } }',
    '}',
    'Emit ("QIYU-RESULT " + ($result | ConvertTo-Json -Compress))',
    'exit 0',
    '',
  ].join('\r\n')
}
/**
 * 写序的唯一载荷：**整份配置 JSON**（credentials 就在里面，它本身就是秘密载体）。
 *
 * ⚠️ 不要拆出单独的 secret 字段：没有任何阶段读它，属于「声明了没人读」的假契约。
 */
export function buildWritePayload(configJson: string): { config: string } {
  return { config: configJson }
}

/** env 只放三个路径变量；secret 永不进 env。 */
export function buildDefaultEnv(configPath: string, parentDir: string, tmpPath = defaultTmpPath(configPath)): Record<string, string> {
  return { QIYU_ACL_FILE: configPath, QIYU_ACL_PARENT: parentDir, QIYU_ACL_TMP: tmpPath }
}

/**
 * 默认 tmp 路径：与目标**同目录**（同卷才能 `MoveFileExW` 换名），名字沿用
 * `writeConfigFile` 的既有约定（`${pid}-${Date.now()}`），并显式给出以便结果记录点名。
 */
export function defaultTmpPath(configPath: string, now: number = Date.now()): string {
  const dir = configPath.slice(0, Math.max(configPath.lastIndexOf('/'), configPath.lastIndexOf('\\')) + 1)
  const base = configPath.slice(dir.length)
  return `${dir}.${base}.tmp-${process.pid}-${now}`
}

// 环境白名单与 PowerShell 绝对路径的唯一实现都在 win-env.ts（读面 probe 与写序脚本共用）；
// 这里转出以保留既有导入面。
export { pickSafeEnv, powershellPath } from './win-env.js'

/**
 * 把脚本作为**压缩后的命令行参数**交给 PowerShell，不落盘。
 *
 * 为什么不再用临时 `.ps1`：%TEMP% 的 ACL 取决于宿主（真机实测可含第三方写权限），
 * 而脚本负责在 READY 前发 checkpoint——能被替换的脚本 = 能诱导 Node 发出 secret。
 * 实测脚本 gzip -9 后 base64 仅约 12KB，UTF-16LE 进命令行约 24KB，低于 CreateProcess
 * 32767 字符上限。PS 5.1 用 .NET 解压 UTF-8 字节还原脚本，不经任何可写目录，
 * 也不产生需要收尾的临时文件。
 *
 * ⚠️ 脚本从命令行进入子进程，因此**绝不能含 secret**（路径走 env、载荷走 stdin）——
 * 这条约束原来靠「临时文件不放 secret」满足，现在同样成立且更严格。
 */
const PS_FLAGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'] as const

/**
 * `-Command` 的命令文本：PowerShell 先解压再执行脚本正文。
 *
 * 为什么不用 `-EncodedCommand`：它要求 UTF-16LE base64，而载荷本身已是 base64，
 * 双层编码把约 12KB 压成 32KB——贴着 32767 的上限，脚本再长一点就会失败。
 * `-Command` 直接接收这段 ASCII（约 12KB）；spawn 的 Windows 引号规则只涉及
 * 双引号，而这里没有双引号，b64 里的 `+`/`/`/`=` 在单引号内是字面量。
 */
export function commandText(script: string): string {
  const b64 = gzipSync(Buffer.from(script, 'utf8'), { level: 9 }).toString('base64')
  // ⚠️ GZipStream 的构造参数是 Stream，不是 byte[]：先把字节包进 MemoryStream（真机
  // 2026-11-28 实测「找不到 GZipStream 的 2 参构造」——`New-Object MemoryStream(,$b)`
  // 里的逗号是 PowerShell 的「单元素数组」写法，去掉它参数会被摊平）。
  return [
    `$b=[Convert]::FromBase64String('${b64}')`,
    '$in=New-Object System.IO.MemoryStream -ArgumentList (, $b)',
    '$gz=New-Object System.IO.Compression.GZipStream($in,[System.IO.Compression.CompressionMode]::Decompress)',
    '$out=New-Object System.IO.MemoryStream',
    '$gz.CopyTo($out); $gz.Dispose()',
    '$s=[Text.Encoding]::UTF8.GetString($out.ToArray()); $out.Dispose()',
    'Invoke-Expression $s',
  ].join('; ')
}

/** 命令行参数；超过 Windows 命令行上限直接判失败（宁可 fail closed 也不落盘）。 */
function commandArgs(script: string): string[] | null {
  const text = commandText(script)
  if (text.length > 30_000) return null
  return [...PS_FLAGS, '-Command', text]
}

// ── 交互协议（Task 5）──────────────────────────────────────────────────────
//
// 为什么需要（设计约束，不是风格选择）：⓪ 的判定必须发生在写 secret 之前，而判定是
// Node 侧的纯函数（`win-acl.ts`）——不能为了同步 `spawnSync` 在 PowerShell 里再实现
// 一份规则（同一判据两个实现点＝漂移）。所以脚本在关键点打印单行 checkpoint，
// Node 判定后回 `GO` / `STOP <problem>`；只有脚本走到写入点并打印 `QIYU-READY`
// 之后，Node 才把配置载荷写进 stdin。**secret 的发送时点由这里保证**。

/** 脚本 → Node 的 checkpoint 行前缀。 */
export const CP_PREFIX = 'QIYU-CP '
/** 脚本 → Node：即将读取载荷（只会在全部 checkpoint 通过之后出现）。 */
export const READY_LINE = 'QIYU-READY'
/** 脚本 → Node 的最终结果行前缀。 */
export const RESULT_PREFIX = 'QIYU-RESULT '

/**
 * 写序**非 ACL**类拒绝的成因文案与修法（唯一出处；`commands/auth.ts` 只做渲染）。
 *
 * 为什么单独一份：这些成因不在 `win-acl.ts` 的 `AclProblem` 集合里（它们不是「ACL 不合规」，
 * 给 icacls/DACL 重建命令是修错对象）。此前它们全落到「请检查目录是否存在、盘符可用」，
 * 把「目录是重解析点」渲染成「路径不存在」——Agent 照做查不到任何东西（Codex 复查 P2）。
 */
const WRITE_REJECTION: Readonly<Record<string, { what: string; fix: string }>> = {
  'parent-is-reparse': {
    what: '父目录（~/.config）是重解析点（符号链接/联接）',
    fix: '确认该重解析点指向何处（fsutil reparsepoint query <路径>），改回真实目录后重试',
  },
  'ancestor-is-reparse': {
    what: 'HOME 或其上级目录是重解析点（符号链接/联接）',
    fix: '确认该重解析点指向何处（fsutil reparsepoint query <路径>），改回真实目录后重试',
  },
  'target-is-reparse': {
    what: '目标路径是重解析点（符号链接/联接）',
    fix: '把该路径换成普通文件（删除链接后重试），本工具不会沿链接写入',
  },
  'dir-is-reparse': {
    what: '配置目录（~/.config/qiyu）是重解析点（符号链接/联接）',
    fix: '确认该重解析点指向何处（fsutil reparsepoint query <路径>），改回真实目录后重试',
  },
  'dir-identity-mismatch': {
    what: '配置目录在判定与使用之间被替换（路径解析到了另一个对象）',
    fix: '确认目录不是符号链接/联接、未被其他程序替换，然后重试',
  },
  'ancestor-identity-mismatch': {
    what: '父目录之上的一级在创建与绑定之间被替换',
    fix: '确认该路径上没有符号链接/联接，且无其他程序正在改写目录结构后重试',
  },
  'ancestor-identity-failed': {
    what: '无法读取父目录与句柄的身份（判不了是否同一对象）',
    fix: '确认 PowerShell 可用且配置位于 NTFS 卷上，然后重试',
  },
  'identity-failed': {
    what: '无法读取配置目录的身份（判不了是否同一对象）',
    fix: '确认 PowerShell 可用且配置目录位于 NTFS 卷上，然后重试',
  },
  'tmp-identity-mismatch': {
    what: '临时文件绑定的身份与写入句柄不一致（父目录在写入期间被改道或替换）',
    fix: '确认配置目录不是符号链接/联接、未被其他程序替换；若有临时文件残留按其路径检查后重试',
  },
  'parent-unparsable': {
    what: '父目录的安全描述符无法解析（判不了）',
    fix: '确认 PowerShell 可用、配置位于 NTFS 卷上；判定不了时不按「ACL 已合格」处理',
  },
  'ancestor-unparsable': {
    what: 'HOME 的安全描述符无法解析（判不了）',
    fix: '确认 PowerShell 可用、配置位于 NTFS 卷上；判定不了时不按「ACL 已合格」处理',
  },
  'dir-unparsable': {
    what: '配置目录的安全描述符无法解析（判不了）',
    fix: '确认 PowerShell 可用、配置目录位于 NTFS 卷上；判定不了时不按「ACL 已合格」处理',
  },
  'groups-unparsable': {
    what: '当前进程的令牌组无法解析（deny ACE 是否命中组判不了）',
    fix: '确认 PowerShell 可用；判定不了组时不会放行写序',
  },
  'missing-selfsid': {
    what: '拿不到当前用户 SID',
    fix: '确认在正常登录的 Windows 会话中运行（服务账户/受限环境可能拿不到）',
  },
  'selfsid-unparsable': {
    what: '当前用户 SID 形状不合法',
    fix: '确认运行环境未篡改令牌；这是判不了的情形，不会自动放行',
  },
  'token-groups-failed': {
    what: '令牌组读取失败',
    fix: '确认 PowerShell 可用；组信息缺失时不会放行写序',
  },
  'restricted-unparsable': {
    what: 'checkpoint 没有携带受限令牌信息（判不了）',
    fix: '确认 PowerShell 可用后重试；判不了令牌形态时不会放行写序',
  },
  'restricted-token': {
    what: '进程运行在受限令牌下（两遍访问检查无法求值）',
    fix: '在非受限（沙箱外）的正常会话中重新执行 auth login',
  },
  'parent-acl-changed': {
    what: '父目录的 ACL 在判定之后、写入之前发生了变化',
    fix: '确认没有其他程序正在改写该目录的权限后重试（本工具会在每次写序前重新判定）',
  },
  'qiyu-acl-changed': {
    what: '配置目录的 ACL 在判定之后、写入之前发生了变化',
    fix: '确认没有其他程序正在改写该目录的权限后重试（本工具会在每次写序前重新判定）',
  },
  'ancestor-acl-changed': {
    what: 'HOME 的 ACL 在判定之后、创建 ~/.config 之前发生了变化',
    fix: '确认没有其他程序正在改写 HOME 的权限后重试（本工具会在每次写序前重新判定）',
  },
  'unexpected-reply': {
    what: '写序脚本收到了意料之外的控制回复（协议被破坏）',
    fix: '重试；若重复出现，检查是否有程序在干扰子进程的标准输入',
  },
  'no-decision': {
    what: '写序脚本等待判定回复时读到 EOF（协议被破坏）',
    fix: '重试；若重复出现，检查是否有程序在干扰子进程的标准输入',
  },
  'missing-paths': {
    what: '写序脚本缺少路径参数',
    fix: '这是内部错误：请报告该问题（重装 CLI 后重试）',
  },
  'temp-insecure': {
    what: '系统临时目录（%TEMP%）缺失，或对当前用户以外的账户可写',
    fix: '把 TEMP 与 TMP 指到一个仅当前用户、SYSTEM、Administrators 可写的目录后重试'
      + '（PowerShell 编译辅助代码要经过它；目录可被他人改写时写入结果不可信）',
  },
  'parent-open-failed': {
    what: '打不开父目录（~/.config 或它的上级）',
    fix: '确认该目录存在、当前用户可访问；路径过长、盘符未就绪也会失败',
  },
  'parent-create-failed': {
    what: '创建 ~/.config 失败',
    fix: '确认 HOME 所在盘可用、磁盘未满，且当前用户对 HOME 有创建子目录的权限',
  },
  'ancestor-open-failed': {
    what: '打不开 HOME 或它的上级目录',
    fix: '确认 HOME 路径存在、当前用户可访问；若 HOME 指向已断开的网络位置，改回本地路径',
  },
  'dir-open-failed': {
    what: '打不开配置目录（~/.config/qiyu）',
    fix: '确认该目录存在、当前用户可访问，且不是已断开的网络位置',
  },
  'dir-create-failed': {
    what: '创建配置目录（~/.config/qiyu）失败',
    fix: '确认 ~/.config 可写、磁盘未满，且没有其他 qiyu 进程同时创建它',
  },
  'reparse-check-failed': {
    what: '无法判定路径是否为重解析点（判不了）',
    fix: '确认 PowerShell 可用后重试；判不了时不会沿链接写入',
  },
  'already-exists': {
    what: '临时文件名已被占用（同一目录下有并发写入或残留）',
    fix: '确认没有其他 qiyu 进程在写同一份配置；若确知是上次中断残留的 .config.json.tmp-* 文件，删除后重试',
  },
  'create-failed': {
    what: '无法以受限权限创建临时文件',
    fix: '确认配置目录可写、所在卷为 NTFS（FAT/exFAT 不支持受保护 DACL）',
  },
  'sddl-mismatch': {
    what: '新建临时文件的实际权限与请求的受限权限不一致',
    fix: '确认配置目录在本地 NTFS 卷上（网络盘/非 NTFS 可能不支持受保护 DACL）',
  },
  'missing-payload': {
    what: '写序脚本没有收到配置载荷（协议被破坏）',
    fix: '重试；若重复出现，检查是否有程序在干扰子进程的标准输入',
  },
  'write-failed': {
    what: '向临时文件写入配置失败',
    fix: '确认磁盘未满、文件未被杀毒软件或其他程序占用后重试',
  },
  'readback-mismatch': {
    what: '临时文件读回的内容与写入的不一致',
    fix: '确认磁盘/文件系统没有损坏后重试；该结果不会被视为写入成功',
  },
  'close-failed': {
    what: '关闭临时文件失败',
    fix: '重试；若重复出现，检查杀毒软件或文件系统是否在拦截文件操作',
  },
  'replace-failed': {
    what: '无法用临时文件替换目标配置文件（目标被占用或不是普通文件）',
    fix: '确认 config.json 是普通文件、未被其他程序打开；换名失败时不会留下半个配置',
  },
  'replace-denied': {
    what: '无法替换目标配置文件：Win32 拒绝访问（错误 5）。两种常见成因：①当前用户对目标缺少删除权限'
      + '（需要目标文件的 DELETE，或父目录的「删除子项」）；②目标带只读属性（只读文件不能被换名覆盖）',
    fix: '按实际成因修：只读属性 → 清除目标文件的只读标记（资源管理器「属性」面板即可）；'
      + '权限不足 → 属主可用 icacls 对目标文件追加授予 (D)，或让 qiyu 目录授予当前用户「删除子项」。'
      + '换名失败时不会留下半个配置',
  },
  'target-open-failed': {
    what: '换名后无法打开目标配置文件复核权限',
    fix: '确认当前用户对 config.json 有读取权限后重试',
  },
  'target-identity-mismatch': {
    what: '换名后的文件与刚写入的临时文件不是同一个对象',
    fix: '确认配置目录未被其他程序改写后重试；该结果不会被视为写入成功',
  },
  'target-sddl-mismatch': {
    what: '换名后目标文件的实际权限与受限权限不一致',
    fix: '确认配置目录的卷支持受保护 DACL，且没有其他程序在改写权限后重试',
  },
  'target-owner-mismatch': {
    what: '换名后目标文件的属主不是当前用户',
    fix: '在本地 NTFS 卷上重试；若目录被强制继承属主（如某些漫游/重定向配置），换回本地用户目录',
  },
  'script-error': {
    what: '写序脚本执行出错（未归类的异常）',
    fix: '重试；若重复出现，把本命令的完整输出反馈给维护者',
  },
  'script-failed': {
    what: '写序脚本没有给出可识别的结果（进程异常退出或输出被截断）',
    fix: '重试；若重复出现，检查安全软件是否在拦截 PowerShell',
  },
  'not-done': {
    what: '写序结果自相矛盾：声称成功却没有走到 done 阶段',
    fix: '重试；若重复出现，把本命令的完整输出反馈给维护者（不会按已写入处理）',
  },
  'interrupted': {
    what: '写序被中断（进程退出或超时）',
    fix: '重新执行 auth login；若上次可能已写入，先按失败提示核对 config.json 的权限',
  },
}

/** 非 ACL 类拒绝的成因文案；不是写序拒绝时返回 undefined。 */
export function describeWriteRejection(problem: string): { what: string; fix: string } | undefined {
  return WRITE_REJECTION[problem]
}

export interface WriteCheckpoint {
  stage: Stage
  /**
   * 'ancestor'（首登、`.config` 尚不存在、建目录**之前**）、'parent'（绑定父目录后）
   * 或 'created'（首次登录已建目录后）。
   */
  phase?: 'ancestor' | 'parent' | 'created'
  /** 脚本探到的当前用户 SID。 */
  selfSid?: string
  /** 待 Node 判定的 ACL 节点（JSON 字符串或已解析对象，形状同 `AclSnapshot`）。 */
  qiyu?: unknown
  parent?: unknown
  /** 首个既有祖先（首登自建 `~/.config` 时为 HOME）的 ACL；同样按写面受信判。 */
  home?: unknown
  /** 进程令牌的组（`"sid;attr"`）：deny ACE 授给组（如 Users）时同样作用于本进程。 */
  groups?: string[]
  /** 进程令牌的 restricting SID（受限令牌）：非空时访问检查语义无法按组判定。 */
  restricted?: string[]
  /** qiyu 是否由本次调用创建。 */
  created?: boolean
  /** 相对打开的身份是否与 qiyu 句柄一致（仅复用档有）。 */
  identityMatch?: boolean
  /** qiyu 是否为重解析点。 */
  reparse?: boolean
}

export type CheckpointDecision = { go: true } | { go: false; problem: string }

const FAILED: WriteScriptResult = { ok: false, stage: 'probe', problem: 'script-failed' }

/** 结果行里允许出现的成因（**封闭集合**）。脚本从命令行进入子进程（见 commandArgs），
 * 但 stdout 仍可能被别的进程注入——结果里的 problem 会被渲染进给 Agent 的错误文案，
 * 任意文本在这里就是可控的回声通道。新增成因必须先加进这个集合。
 * 导出供不变式测试：集合里每个成因都必须有 `WRITE_REJECTION` 文案。 */
export const WRITE_PROBLEMS: ReadonlySet<string> = new Set([
  'temp-insecure',
  'missing-paths', 'parent-open-failed', 'parent-create-failed', 'parent-is-reparse', 'ancestor-open-failed', 'ancestor-unparsable',
  'ancestor-identity-failed', 'ancestor-identity-mismatch', 'ancestor-is-reparse', 'dir-open-failed',
  'dir-create-failed', 'identity-failed', 'reparse-check-failed', 'token-groups-failed', 'parent-unparsable',
  'dir-unparsable', 'already-exists', 'create-failed', 'sddl-mismatch', 'no-decision', 'unexpected-reply',
  // 脚本直接产出、必须放行的两码（此前漏在集合外，被 coerceResult 收敛成 script-failed）。
  'restricted-unparsable',
  'missing-payload', 'write-failed', 'readback-mismatch', 'close-failed', 'target-is-reparse', 'replace-failed', 'replace-denied',
  'target-open-failed', 'target-identity-mismatch', 'target-sddl-mismatch', 'target-owner-mismatch',
  'parent-acl-changed', 'qiyu-acl-changed', 'ancestor-acl-changed', 'script-error', 'script-failed', 'interrupted',
  // tmp 绑定：创建后与换名前各按 qiyu 句柄相对打开比对身份（祖先被换时绝对路径会改道）。
  'tmp-identity-mismatch',
])

/**
 * 单行结果的纯解析入口：取 stdout 的**最后一行**（PS 的 progress/CLIXML 噪声在前）。
 * 交互通道逐行处理，不走这里；这个导出是协议解析的测试缝，避免测试再去搭一条
 * 「一次性喂载荷」的旁路通道（那类旁路曾绕过全部 checkpoint）。
 */
export function parseWriteOutput(stdout: string): WriteScriptResult | null {
  const lines = stdout.split(/\r?\n/)
  let last = ''
  for (const line of lines) if (line.trim() !== '') last = line
  if (last === '') return null
  try {
    return coerceResult(JSON.parse(last.startsWith(RESULT_PREFIX) ? last.slice(RESULT_PREFIX.length) : last))
  } catch {
    return null
  }
}

function isStage(v: unknown): v is Stage {
  return typeof v === 'string' && (STAGES as readonly string[]).includes(v)
}

/** 封闭形状校验（协议结果行）：不合法一律回 null，由调用方收敛为 script-failed。 */
function coerceResult(data: unknown): WriteScriptResult | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const d = data as Record<string, unknown>
  if (typeof d.ok !== 'boolean' || !isStage(d.stage)) return null
  // `ok:true` 的含义是「走到该 stage 为止没有失败」；发版脚本只在整条写序走完时给
  // stage='done'，成功判据必须显式要求 done。`done` 是终态，带 ok:false 是自相矛盾。
  if (!d.ok && d.stage === 'done') return null
  if (!d.ok && (typeof d.problem !== 'string' || !WRITE_PROBLEMS.has(d.problem))) return null
  if (d.ok && d.problem !== undefined) return null
  for (const k of ['problem', 'selfSid', 'path', 'sddlReadback'] as const) {
    if (d[k] !== undefined && typeof d[k] !== 'string') return null
  }
  if (typeof d.selfSid === 'string' && !isWellFormedSid(d.selfSid)) return null
  if (d.tmpLeft !== undefined && typeof d.tmpLeft !== 'boolean') return null
  const out: WriteScriptResult = { ok: d.ok, stage: d.stage }
  if (typeof d.problem === 'string') out.problem = d.problem
  if (typeof d.selfSid === 'string') out.selfSid = d.selfSid
  if (typeof d.path === 'string') out.path = d.path
  if (typeof d.sddlReadback === 'string') out.sddlReadback = d.sddlReadback
  if (typeof d.tmpLeft === 'boolean') out.tmpLeft = d.tmpLeft
  return out
}

const STAGE_INDEX: ReadonlyMap<Stage, number> = new Map(STAGES.map((s, i) => [s, i]))
const CP_PHASES = ['ancestor', 'parent', 'created'] as const

/**
 * checkpoint 行的**封闭形状**（语义判定在 `onCheckpoint` / `judgeCheckpoint`）。
 *
 * 为什么要在这里再校验一次：Node 只认子进程 stdout——无论脚本被篡改还是输出被注入，
 * 畸形/乱序的 checkpoint 都必须挡住。形状与次序在这里收敛，语义交给纯函数判据。
 */
function coerceCheckpoint(data: unknown): WriteCheckpoint | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const d = data as Record<string, unknown>
  if (d.stage !== 'probe') return null
  if (typeof d.phase !== 'string' || !(CP_PHASES as readonly string[]).includes(d.phase)) return null
  if (typeof d.selfSid !== 'string' || !isWellFormedSid(d.selfSid)) return null
  for (const k of ['created', 'identityMatch', 'reparse'] as const) {
    if (d[k] !== undefined && typeof d[k] !== 'boolean') return null
  }
  if (!Array.isArray(d.groups) || d.groups.some((g) => typeof g !== 'string')) return null
  if (!Array.isArray(d.restricted) || d.restricted.some((g) => typeof g !== 'string')) return null
  return d as unknown as WriteCheckpoint
}

/**
 * checkpoint 的**次序**契约——脚本真实只会走这几条路径：
 * [parent(created=false)]（复用）、[parent(created=true), created]（首登无 qiyu）、
 * [ancestor, parent(created=true), created]（首登无 .config）。
 * 任何别的次序都说明 stdout 不是本脚本的，不能据此发送 secret。
 */
function checkpointOrderProblem(seen: readonly string[], cp: WriteCheckpoint): boolean {
  const phase = cp.phase
  if (seen.includes(phase as string)) return true
  if (phase === 'ancestor') return seen.length !== 0 || cp.created === true
  if (phase === 'created') return seen[seen.length - 1] !== 'parent' || cp.created !== true
  return false
}

export interface ChildLike {
  stdin: { write(chunk: string): unknown; end(): void; on?(event: 'error', cb: (arg: unknown) => void): unknown } | null
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown } | null
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown } | null
  on(event: 'close' | 'exit' | 'error', cb: (arg: unknown) => void): unknown
  kill(): unknown
}

export type SpawnLike = (cmd: string, argv: string[], opts: Record<string, unknown>) => ChildLike

export interface InteractiveArgs {
  script: string
  configPath: string
  parentDir: string
  tmpPath: string
  /** 整份配置 JSON（秘密载体）——只有 READY 之后才会写进子进程 stdin。 */
  config: string
  onCheckpoint: (cp: WriteCheckpoint) => CheckpointDecision
  spawnImpl?: SpawnLike
  timeoutMs?: number
  /**
   * 子进程 stderr 的观察缝（**仅测试用**；生产不传）。
   *
   * 默认丢弃 stderr：它可能夹带外部字节（路径/报文），不得进入给 Agent 的文案。
   * e2e 在失败时用它把 PowerShell 的真实报错带进断言消息——否则 CI 只能看到
   * `script-error` 这个码，看不到异常本身（2026-11-29 排查循环）。
   */
  onStderr?: (text: string) => void
}

/**
 * 跑交互式写序。返回与 `runWriteScript` 同形状的封闭结果。
 *
 * 失败一律 `{ ok:false, stage:'probe', problem:'script-failed' }`（含：子进程启动失败、
 * 非 0 退出、超时、结果行缺失/畸形）。原始 stderr 不回传（可能夹带路径等外部字节）。
 */
export function runWriteInteractive(args: InteractiveArgs): Promise<WriteScriptResult> {
  const timeoutMs = args.timeoutMs ?? 20_000
  const spawnImpl = args.spawnImpl ?? (spawn as unknown as SpawnLike)
  const env = { ...pickSafeEnv(), ...buildDefaultEnv(args.configPath, args.parentDir, args.tmpPath) }

  return new Promise((resolve) => {
    let settled = false
    const finish = (r: WriteScriptResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch { /* 已退出 */ }
      resolve(r)
    }

    const argv = commandArgs(args.script)
    if (argv === null) {
      resolve({ ...FAILED })
      return
    }
    let child: ChildLike
    try {
      child = spawnImpl(powershellPath(), argv, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch {
      resolve({ ...FAILED })
      return
    }

    let payloadSent = false
    const unknown = (): WriteScriptResult => ({ ok: false, stage: 'write-secret', problem: 'interrupted', outcomeUnknown: true })
    const failNow = (): WriteScriptResult => (payloadSent ? unknown() : { ...FAILED })
    const timer = setTimeout(() => finish(failNow()), timeoutMs)
    let buffer = ''
    /** 任一 checkpoint 被拒后，即使脚本仍打印 READY 也**不得**发送秘密。 */
    let denied: string | null = null
    /** 已通过的 checkpoint 相位次序（READY 必须等它们全部完成）。 */
    const seen: string[] = []
    let lastParentCreated: boolean | undefined

    /** READY 只在这几条路径的终点合法；否则等于「脚本跳过了判定就要 secret」。 */
    const checkpointsComplete = (): boolean => {
      const last = seen[seen.length - 1]
      return last === 'created' || (last === 'parent' && lastParentCreated === false)
    }

    const onLine = (line: string): void => {
      if (settled) return
      if (line.startsWith(CP_PREFIX)) {
        let cp: WriteCheckpoint | null
        try {
          cp = coerceCheckpoint(JSON.parse(line.slice(CP_PREFIX.length)))
        } catch {
          cp = null
        }
        // checkpoint 只出现在载荷之前；畸形/乱序的 checkpoint 一律判协议被破坏。
        if (cp === null || payloadSent || checkpointOrderProblem(seen, cp)) { finish(failNow()); return }
        seen.push(cp.phase as string)
        if (cp.phase === 'parent') lastParentCreated = cp.created
        let decision: CheckpointDecision
        try {
          decision = args.onCheckpoint(cp)
        } catch {
          finish(failNow())
          return
        }
        if (!decision.go) denied = decision.problem
        try {
          child.stdin?.write(decision.go ? 'GO\n' : `STOP ${decision.problem}\n`)
        } catch {
          finish(failNow())
        }
        return
      }
      if (line.trim() === READY_LINE) {
        // 载荷只在这里发送：它是 secret 进入子进程的唯一时点。
        if (denied !== null) { finish({ ok: false, stage: 'probe', problem: denied }); return }
        if (payloadSent) return
        // 载荷之前必须走完全部 checkpoint：没有判定的 READY 只是「脚本想要 secret」。
        if (!checkpointsComplete()) { finish({ ...FAILED }); return }
        payloadSent = true
        try {
          child.stdin?.write(`${JSON.stringify({ config: args.config })}\n`)
        } catch {
          finish(failNow())
        }
        return
      }
      if (line.startsWith(RESULT_PREFIX)) {
        // 被拒后脚本会把 STOP 文本回显进结果行——那是判定侧的码（不在结果封闭集合里）。
        // 直接采信我们自己的判定，不要让回显参与解析。
        //
        // 威胁模型边界（Codex 复查 F1）：本行仍是「子进程自报」。能往这条管道里注入
        // `done` 的主体，必须已经能以当前用户身份执行代码（管道句柄只随 spawn 继承）
        // 或是管理员——同一主体本就能直接读子进程内存/环境变量里的 secret，伪造结果
        // 不构成额外提权。封闭集合/阶段次序/载荷时序挡住的是「脚本被替换或输出被
        // 非特权注入」一类，而不是同用户攻击者。
        if (denied !== null && !payloadSent) { finish({ ok: false, stage: 'probe', problem: denied }); return }
        let parsed: WriteScriptResult | null
        try {
          parsed = coerceResult(JSON.parse(line.slice(RESULT_PREFIX.length)))
        } catch {
          parsed = null
        }
        // 没发过载荷却声称走到 write-secret 之后（含 done）：不可能的结果，按协议破坏处理。
        if (parsed !== null && !payloadSent && STAGE_INDEX.get(parsed.stage)! >= STAGE_INDEX.get('write-secret')!) {
          parsed = null
        }
        finish(parsed ?? (payloadSent ? unknown() : { ...FAILED }))
      }
    }

    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString()
      for (;;) {
        const idx = buffer.search(/\r?\n/)
        if (idx < 0) break
        const line = buffer.slice(0, idx)
        const sepLen = buffer.startsWith('\r\n', idx) ? 2 : 1
        buffer = buffer.slice(idx + sepLen)
        onLine(line)
      }
    })
    // 'close' 而不是 'exit'：exit 可能先于最后一行 stdout 到达，会把已完成的写入判成失败。
    child.on('close', () => {
      if (!settled) finish(failNow())
    })
    child.on('error', () => finish(failNow()))
    // stderr 必须排空：PS 5.1 的告警风暴写满 64KB 匿名管道后子进程会阻塞，始终等不到
    // RESULT → 20s 超时 → 明明写成功却被报「结果未知」（真机 A/B 验证阈值 64KB/128KB）。
    // 原始 stderr 本就不回传（可能夹带外部字节），这里默认直接丢弃；
    // `onStderr` 只是测试观察缝。
    child.stderr?.on('data', (chunk) => {
      if (args.onStderr === undefined) return
      try { args.onStderr(String(chunk)) } catch { /* 观察者异常不影响协议 */ }
    })
    // 子进程提前关闭 stdin 时 write() 会异步发 error；不挂监听会变成未捕获异常。
    child.stdin?.on?.('error', () => finish(failNow()))
  })
}

// ── 判定与入口（Task 6）────────────────────────────────────────────────────

/** `evaluateParentAcl` 的结果用于 HOME 时，改成 ancestor-* 语境（hint 才能修对对象）。 */
function ancestorProblem(p: AclProblem): AclProblem {
  switch (p) {
    case 'parent-writable': return 'ancestor-writable'
    case 'parent-untrusted-owner': return 'ancestor-untrusted-owner'
    case 'dacl-missing': return 'ancestor-dacl-missing'
    case 'unsupported-ace': return 'ancestor-unsupported-ace'
    default: return p
  }
}

/** checkpoint 的**默认判定**：全部走 `win-acl.ts` 的纯函数（唯一判据实现点）。 */
export function judgeCheckpoint(cp: WriteCheckpoint): CheckpointDecision {
  const userSid = cp.selfSid
  if (typeof userSid !== 'string' || userSid === '') return { go: false, problem: 'missing-selfsid' }
  if (!isWellFormedSid(userSid)) return { go: false, problem: 'selfsid-unparsable' }
  // 组列表是 deny 求值的一部分：缺失/空/形状不对一律判不了——假装「没有组」会静默放行组 deny。
  if (cp.groups === undefined || !Array.isArray(cp.groups) || cp.groups.length === 0) {
    return { go: false, problem: 'groups-unparsable' }
  }
  // 受限令牌（restricting SID 非空）下，访问检查要先求 restricting 集合——按组冒充「完整
  // 令牌」会把判不了说成已判定。读面同样拒绝（restricted-token）。缺失字段=没采集，也判不了。
  if (!Array.isArray(cp.restricted)) return { go: false, problem: 'restricted-unparsable' }
  if (cp.restricted.length > 0) return { go: false, problem: 'restricted-token' }
  const groups: TokenSnapshot['groups'] = []
  for (const g of cp.groups) {
    if (typeof g !== 'string') return { go: false, problem: 'groups-unparsable' }
    const parts = g.split(';')
    if (parts.length !== 2) return { go: false, problem: 'groups-unparsable' }
    const [gsid, gattr] = parts
    if (!isWellFormedSid(gsid) || !/^\d+$/.test(gattr)) return { go: false, problem: 'groups-unparsable' }
    const attr = Number(gattr)
    if (!Number.isSafeInteger(attr) || attr < 0 || attr > 0xffffffff) return { go: false, problem: 'groups-unparsable' }
    groups.push({ sid: gsid, attr })
  }
  const token: TokenSnapshot = { userSid, groups, restrictedSids: [] }
  const parse = (v: unknown): ReturnType<typeof parseAclSnapshot> => {
    if (typeof v === 'string') { try { return parseAclSnapshot(JSON.parse(v)) } catch { return null } }
    return parseAclSnapshot(v)
  }
  if (cp.phase === 'ancestor') {
    const home = parse(cp.home)
    if (home === null) return { go: false, problem: 'ancestor-unparsable' }
    const hv = evaluateParentAcl(home, token)
    // 语境前缀决定 hint 该修哪个对象：ancestor-* → HOME（up2 只在它自己的成因里点名）。
    return hv.ok ? { go: true } : { go: false, problem: ancestorProblem(hv.problem) }
  }
  if (cp.phase === 'created') {
    // CP2 只带新建目录的材料：父目录已在 CP1 判过（GO 才可能走到建目录），不重复。
    if (cp.reparse === true) return { go: false, problem: 'dir-is-reparse' }
    if (cp.identityMatch !== true) return { go: false, problem: 'dir-identity-mismatch' }
    const qiyu = parse(cp.qiyu)
    if (qiyu === null) return { go: false, problem: 'dir-unparsable' }
    const dv = evaluateDirectoryAcl(qiyu, userSid, token)
    return dv.ok ? { go: true } : { go: false, problem: dv.problem }
  }
  if (cp.home !== undefined) {
    const home = parse(cp.home)
    if (home === null) return { go: false, problem: 'ancestor-unparsable' }
    const hv = evaluateParentAcl(home, token)
    // 语境前缀决定 hint 该修哪个对象：ancestor-* → HOME，parent-* → ~/.config。
    if (!hv.ok) return { go: false, problem: ancestorProblem(hv.problem) }
  }
  const parent = parse(cp.parent)
  if (parent === null) return { go: false, problem: 'parent-unparsable' }
  const pv = evaluateParentAcl(parent, token)
  if (!pv.ok) return { go: false, problem: parentProblem(pv.problem) }
  // phase 'parent'：复用档（目录已存在）在同一个 checkpoint 里附带了 qiyu 的判定材料。
  if (cp.created !== true) {
    if (cp.reparse === true) return { go: false, problem: 'dir-is-reparse' }
    if (cp.identityMatch !== true) return { go: false, problem: 'dir-identity-mismatch' }
    const qiyu = parse(cp.qiyu)
    if (qiyu === null) return { go: false, problem: 'dir-unparsable' }
    const dv = evaluateDirectoryAcl(qiyu, userSid, token)
    if (!dv.ok) return { go: false, problem: dv.problem }
  }
  return { go: true }
}

/** 写序失败：带 stage 与 problem，供上层渲染成带修法的错误。 */
export class WinWriteError extends Error {
  /**
   * `wroteTarget`：就绪判据是「stage === 'verify-target'」——换入已发生，目标内容已是新凭证，
   * 只是换入后的 ACL 复核没过；此时不能说「凭证未写入」，否则 Agent 会以为旧配置还在。
   */
  constructor(
    readonly stage: Stage, readonly problem: string, readonly selfSid?: string,
    readonly tmpPath?: string, readonly tmpLeft?: boolean, readonly outcomeUnknown?: boolean,
  ) {
    super(`Windows 写序在 ${stage} 阶段失败（${problem}）`)
    this.name = 'WinWriteError'
  }
  get wroteTarget(): boolean {
    // 只有「身份已确认、仅 ACL 不符」才能断言内容是新凭证；身份不符/打不开目标都属结果未知。
    return this.stage === 'verify-target'
      && (this.problem === 'target-sddl-mismatch' || this.problem === 'target-owner-mismatch')
  }}

export interface WinWriteOptions {
  run?: typeof runWriteInteractive
  judge?: (cp: WriteCheckpoint) => CheckpointDecision
}

/**
 * win32 的配置写入入口：整条写序（⓪–⑥）在一个 PowerShell 进程内完成。
 *
 * 成功判据必须显式是 `stage === 'done'`（`ok:true` 只表示「走到该 stage 没失败」）。
 * 失败抛 `WinWriteError`，**不返回部分成功**——上层据此报 `config_insecure` 而不是
 * `configured:true`。
 */
export async function writeConfigFileWin32(
  configPath: string, serialized: string, opts: WinWriteOptions = {},
): Promise<void> {
  const parentDir = configPath.slice(0, Math.max(configPath.lastIndexOf('/'), configPath.lastIndexOf('\\')))
  const tmpPath = defaultTmpPath(configPath)
  const script = renderWriteScript({ configPath, parentDir, tmpPath })
  const run = opts.run ?? runWriteInteractive
  const judge = opts.judge ?? judgeCheckpoint
  const r = await run({
    script, configPath, parentDir, tmpPath, config: serialized,
    onCheckpoint: judge,
  })
  if (!r.ok || r.stage !== 'done') {
    throw new WinWriteError(r.stage, r.problem ?? 'not-done', r.selfSid, tmpPath, r.tmpLeft, r.outcomeUnknown)
  }
}
