using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using DiskCleaner.Scan;
using Microsoft.Win32.SafeHandles;

namespace DiskCleaner.Clean
{
    public static class DenyReason
    {
        public const string Wildcard = "WILDCARD";
        public const string NotAbsolute = "NOT_ABSOLUTE";
        public const string Protected = "PROTECTED";
        public const string DenyDir = "DENYLIST_DIR";
        public const string DenyExt = "DENYLIST_EXT";
        public const string OutOfScope = "OUT_OF_SCOPE";
        public const string IsDirectory = "IS_DIRECTORY";
        public const string NotFound = "NOT_FOUND";
        public const string ReparseInPath = "REPARSE_IN_PATH";
        public const string IdentityChanged = "IDENTITY_CHANGED";
        public const string TooLarge = "TOO_LARGE";
        public const string Root = "ROOT";
        public const string Metafile = "METAFILE";
        public const string SystemFile = "SYSTEM_FILE";
        public const string AdminRequired = "ADMIN_REQUIRED";
        public const string ForbiddenTier = "FORBIDDEN_TIER";
    }

    /// <summary>
    /// 删除前的硬性拦截。这一层的存在不依赖规则库：
    /// 即使规则被人改错、即使请求是手工构造的，这里也必须挡住。
    /// </summary>
    public static class Safety
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct BY_HANDLE_FILE_INFORMATION
        {
            public uint FileAttributes;
            public uint CreationTimeLow, CreationTimeHigh;
            public uint LastAccessTimeLow, LastAccessTimeHigh;
            public uint LastWriteTimeLow, LastWriteTimeHigh;
            public uint VolumeSerialNumber;
            public uint FileSizeHigh, FileSizeLow;
            public uint NumberOfLinks;
            public uint FileIndexHigh, FileIndexLow;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string lpFileName, uint dwDesiredAccess, uint dwShareMode,
            IntPtr lpSecurityAttributes, uint dwCreationDisposition,
            uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandle(
            SafeFileHandle hFile, out BY_HANDLE_FILE_INFORMATION info);

        private const uint FILE_READ_ATTRIBUTES = 0x00000080;
        private const uint FILE_SHARE_ALL = 0x00000007;
        private const uint OPEN_EXISTING = 3;
        private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

        private static readonly string[] DenyDirs = new string[]
        {
            @"\windows\system32",
            @"\windows\syswow64",
            @"\windows\winsxs",
            @"\windows\installer",
            @"\windows\servicing",
            @"\windows\fonts",
            @"\windows\boot",
            @"\windows\system32\config",
            @"\program files",
            @"\program files (x86)",
            @"\system volume information",
            @"\efi",
            @"\boot",
            @"\recovery",
            @"\$extend",
        };

        private static readonly string[] DenyRootFiles = new string[]
        {
            "pagefile.sys", "swapfile.sys", "hiberfil.sys",
            "bootmgr", "bootnxt", "bootsect.bak", "dumpstack.log", "dumpstack.log.tmp"
        };

        private static readonly string[] DenyMetafiles = new string[]
        {
            "$mft", "$mftmirr", "$logfile", "$volume", "$attrdef",
            "$bitmap", "$boot", "$badclus", "$secure", "$upcase", "$extend"
        };

        private static readonly string[] DenyExts = new string[]
        {
            ".pst", ".vhd", ".vhdx", ".vhdset", ".vmdk", ".avhdx", ".vdi",
            ".edb", ".mdf", ".ldf", ".bcd", ".bkf"
        };

        private static readonly string[] DenyNames = new string[]
        {
            "ntuser.dat", "ntuser.dat.log", "usrclass.dat"
        };

        private static readonly string[] DenyLeafDirs = new string[]
        {
            ".git", ".ssh", ".gnupg"
        };

        public static bool IsElevated()
        {
            try
            {
                using (WindowsIdentity id = WindowsIdentity.GetCurrent())
                {
                    var p = new WindowsPrincipal(id);
                    return p.IsInRole(WindowsBuiltInRole.Administrator);
                }
            }
            catch { return false; }
        }

        /// <summary>路径上任意一级是重解析点则返回 true。junction 可以把删除重定向到批准范围之外。</summary>
        public static bool HasReparseInPath(string fullPath)
        {
            string dir;
            try { dir = Path.GetDirectoryName(fullPath); }
            catch { return true; }

            int guard = 0;
            while (!string.IsNullOrEmpty(dir) && guard++ < 64)
            {
                try
                {
                    var di = new DirectoryInfo(Walker.LongPath(dir));
                    if (di.Exists && (di.Attributes & FileAttributes.ReparsePoint) != 0) return true;
                }
                catch { return true; }

                string parent;
                try { parent = Path.GetDirectoryName(dir); }
                catch { return false; }
                if (parent == dir) break;
                dir = parent;
            }
            return false;
        }

        /// <summary>
        /// 纯路径检查，无 I/O。返回 null 表示通过。
        /// </summary>
        public static string CheckPath(string path, bool isDir)
        {
            if (string.IsNullOrWhiteSpace(path)) return DenyReason.NotAbsolute;
            if (path.IndexOf('*') >= 0 || path.IndexOf('?') >= 0) return DenyReason.Wildcard;
            if (path.Length < 3 || path[1] != ':' || (path[2] != '\\' && path[2] != '/')) return DenyReason.NotAbsolute;
            if (path.Length == 3) return DenyReason.Root;

            string lower = path.ToLowerInvariant().Replace('/', '\\');

            // NTFS 元文件
            string rootRel = lower.Substring(3);
            string firstSeg = rootRel;
            int bs = rootRel.IndexOf('\\');
            if (bs > 0) firstSeg = rootRel.Substring(0, bs);
            for (int i = 0; i < DenyMetafiles.Length; i++)
                if (firstSeg == DenyMetafiles[i]) return DenyReason.Metafile;

            // 根级系统文件
            if (bs < 0)
            {
                for (int i = 0; i < DenyRootFiles.Length; i++)
                    if (rootRel == DenyRootFiles[i]) return DenyReason.SystemFile;
            }

            // 禁止目录：路径形如 "c:\windows\system32"，d 以单个反斜杠开头，
            // 所以用 2 + d.Length 作为下界（2 是 "c:" 的长度）。
            for (int i = 0; i < DenyDirs.Length; i++)
            {
                string d = DenyDirs[i];
                if (lower.Length >= 2 + d.Length && string.CompareOrdinal(lower, 2, d, 0, d.Length) == 0)
                {
                    int after = 2 + d.Length;
                    if (lower.Length == after || lower[after] == '\\') return DenyReason.DenyDir;
                }
            }

            // 叶子目录名
            string leaf = Path.GetFileName(lower);
            for (int i = 0; i < DenyLeafDirs.Length; i++)
                if (leaf == DenyLeafDirs[i]) return DenyReason.DenyDir;

            // 扩展名
            string ext = Path.GetExtension(lower);
            if (ext.Length > 0)
            {
                for (int i = 0; i < DenyExts.Length; i++)
                    if (ext == DenyExts[i]) return DenyReason.DenyExt;
            }

            // 注册表 hive 文件名
            string name = Path.GetFileName(lower);
            for (int i = 0; i < DenyNames.Length; i++)
                if (name == DenyNames[i]) return DenyReason.Protected;

            return null;
        }

        /// <summary>
        /// 文件系统层面的复核。expectedFileId 为 0 表示跳过身份比对。
        /// 返回 null 表示通过。
        /// </summary>
        public static string CheckHandle(string path, bool isDir, long expectedFileId)
        {
            string openPath = Walker.LongPath(path);
            SafeFileHandle h = CreateFileW(
                openPath, FILE_READ_ATTRIBUTES, FILE_SHARE_ALL,
                IntPtr.Zero, OPEN_EXISTING,
                isDir ? FILE_FLAG_BACKUP_SEMANTICS : 0, IntPtr.Zero);

            if (h.IsInvalid)
            {
                int err = Marshal.GetLastWin32Error();
                h.Dispose();
                // 2 = 找不到；3 = 路径不存在；5 = 拒绝访问
                if (err == 2 || err == 3) return DenyReason.NotFound;
                if (err == 5) return DenyReason.Protected;
                return DenyReason.NotFound;
            }

            try
            {
                BY_HANDLE_FILE_INFORMATION info;
                if (!GetFileInformationByHandle(h, out info)) return null;

                bool reallyDir = (info.FileAttributes & 0x10) != 0;
                if (reallyDir != isDir) return DenyReason.IsDirectory;

                if (expectedFileId != 0)
                {
                    long actual = ((long)info.FileIndexHigh << 32) | (long)info.FileIndexLow;
                    long expected = expectedFileId & 0xFFFFFFFFFFFFL;
                    if ((actual & 0xFFFFFFFFFFFFL) != expected) return DenyReason.IdentityChanged;
                }
                return null;
            }
            finally { h.Dispose(); }
        }

        /// <summary>合并检查：路径 + 重解析点 + 句柄。</summary>
        public static string Check(string path, bool isDir, long expectedFileId)
        {
            string r = CheckPath(path, isDir);
            if (r != null) return r;
            if (HasReparseInPath(path)) return DenyReason.ReparseInPath;
            return CheckHandle(path, isDir, expectedFileId);
        }
    }
}
