using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using DiskCleaner.Rules;
using DiskCleaner.Scan;

namespace DiskCleaner.Clean
{
    public sealed class PlanItem
    {
        public int Node;
        public string Path;
        public long Bytes;
        public bool IsDir;
        public string Mode;          // recycle | permanent
        public string Tier;
        public long FileId;
    }

    public sealed class BlockedItem
    {
        public int Node;
        public string Path;
        public string Reason;
        public string Message;
    }

    public sealed class DeletePlan
    {
        public string Id;
        public readonly List<PlanItem> Items = new List<PlanItem>();
        public readonly List<BlockedItem> Blocked = new List<BlockedItem>();
        public long TotalBytes;
        public long PermanentBytes;
        public DateTime CreatedAt = DateTime.UtcNow;
    }

    public sealed class DeletedItem
    {
        public string Path;
        public long Bytes;
        public string Mode;
    }

    public sealed class FailedItem
    {
        public string Path;
        public string Reason;
        public int Code;
        public string Message;
    }

    public sealed class DeleteReport
    {
        public string ReportId;
        public long FreedBytes;
        public long ElapsedMs;
        public readonly List<DeletedItem> Deleted = new List<DeletedItem>();
        public readonly List<FailedItem> Skipped = new List<FailedItem>();
        public readonly List<FailedItem> Failed = new List<FailedItem>();
    }

    public sealed class ExecuteJob
    {
        public string JobId;
        public volatile string State;     // running | done | error
        public volatile string Current;
        public volatile string Phase;
        public int Done;
        public int Total;
        public long FreedBytes;
        public string ReportId;
        public string Error;
        public volatile bool CancelRequested;
    }

    public static class Cleaner
    {
        // ---- 回收站：SHFileOperation 要求 STA 线程 ----
        private const uint FO_DELETE = 3;
        private const ushort FOF_SILENT = 0x0004;
        private const ushort FOF_NOCONFIRMATION = 0x0010;
        private const ushort FOF_ALLOWUNDO = 0x0040;
        private const ushort FOF_NOERRORUI = 0x0400;
        private const ushort FOF_NOCONFIRMMKDIR = 0x0200;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct SHFILEOPSTRUCT
        {
            public IntPtr hwnd;
            public uint wFunc;
            [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
            [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
            public ushort fFlags;
            public int fAnyOperationsAborted;
            public IntPtr hNameMappings;
            [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = false)]
        private static extern int SHFileOperation(ref SHFILEOPSTRUCT lpFileOp);

        [StructLayout(LayoutKind.Sequential)]
        private struct SHQUERYRBINFO
        {
            public uint cbSize;
            public long i64Size;
            public long i64NumItems;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SHQueryRecycleBin(string pszRootPath, ref SHQUERYRBINFO pSHQueryRBInfo);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetDiskFreeSpaceEx(string lpDirectoryName,
            out ulong freeBytesAvailable, out ulong totalNumberOfBytes, out ulong totalNumberOfFreeBytes);

        /// <summary>回收站配额估算：取卷容量的 5%，只用于提示「将永久删除」。</summary>
        public static long RecycleQuotaEstimate(string root)
        {
            try
            {
                ulong avail, total, free;
                if (GetDiskFreeSpaceEx(root, out avail, out total, out free))
                    return (long)(total / 20);
            }
            catch { }
            return 0;
        }

        public static long RecycleBinSize(string root)
        {
            try
            {
                var info = new SHQUERYRBINFO();
                info.cbSize = (uint)Marshal.SizeOf(typeof(SHQUERYRBINFO));
                if (SHQueryRecycleBin(root, ref info) == 0) return info.i64Size;
            }
            catch { }
            return 0;
        }

        /// <summary>送回收站。返回 0 表示成功。</summary>
        internal static int RecycleOne(string path)
        {
            var op = new SHFILEOPSTRUCT();
            op.wFunc = FO_DELETE;
            // 双 NUL 结尾：字符串自身带一个 \0，marshaler 再补一个
            op.pFrom = Walker.LongPath(path) + "\0";
            op.pTo = null;
            op.fFlags = (ushort)(FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR);
            return SHFileOperation(ref op);
        }


        /// <summary>
        /// 一批文件一次送回收站。逐条调用约 93 ms/项，批量约 21 ms/项，
        /// 所以回收站按批提交，调用后再由调用方逐项核对是否真的消失。
        /// </summary>
        internal static int RecycleBatch(IList<string> paths)
        {
            if (paths == null || paths.Count == 0) return 0;
            var sb = new StringBuilder();
            for (int i = 0; i < paths.Count; i++)
            {
                sb.Append(Walker.LongPath(paths[i]));
                sb.Append('\0');
            }
            sb.Append('\0');

            var op = new SHFILEOPSTRUCT();
            op.wFunc = FO_DELETE;
            op.pFrom = sb.ToString();
            op.pTo = null;
            op.fFlags = (ushort)(FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR);
            return SHFileOperation(ref op);
        }

        internal static void DeletePermanently(string path, bool isDir)
        {
            string p = Walker.LongPath(path);
            if (isDir)
            {
                ClearReadOnly(p);
                Directory.Delete(p, true);
            }
            else
            {
                File.SetAttributes(p, FileAttributes.Normal);
                File.Delete(p);
            }
        }

        private static void ClearReadOnly(string dir)
        {
            try
            {
                var d = new DirectoryInfo(dir);
                foreach (FileSystemInfo f in d.GetFileSystemInfos())
                {
                    if ((f.Attributes & FileAttributes.ReadOnly) != 0)
                    {
                        try { f.Attributes = f.Attributes & ~FileAttributes.ReadOnly; } catch { }
                    }
                    var sub = f as DirectoryInfo;
                    if (sub != null && (sub.Attributes & FileAttributes.ReparsePoint) == 0)
                    {
                        try { ClearReadOnly(sub.FullName); } catch { }
                    }
                }
            }
            catch { }
        }

        /// <summary>
        /// 生成删除计划。核心语义：walk.all / walk.files 规则的删除单位是「目录里的内容」，
        /// 不是目录本身；直接删容器会连带抹掉目录，且容器的分级常被上层 forbidden 规则覆盖。
        /// </summary>
        /// <param name="recycleRoots">
        /// 用户逐个指定「这一项要放回收站」的建议根节点。展开成子项后，整组都走回收站。
        /// 传 null 表示全部按默认策略。
        /// </param>
        public static DeletePlan BuildPlan(string planId, Tree tree, RuleSet rules, int[] nodeIds,
            long permanentLimit, HashSet<int> recycleRoots, out string rootPath)
        {
            var plan = new DeletePlan();
            plan.Id = planId;
            rootPath = tree.Name(0);

            // 建议命中表：nodeId -> 规则下标，标出「规则认为这个节点是一个清理单位」
            var hitOf = new Dictionary<int, int>();
            if (rules.Hits != null)
            {
                for (int i = 0; i < rules.Hits.Count; i++)
                {
                    if (!hitOf.ContainsKey(rules.Hits[i].Node)) hitOf[rules.Hits[i].Node] = rules.Hits[i].RuleIndex;
                }
            }

            var set = new HashSet<int>();
            for (int i = 0; i < nodeIds.Length; i++) set.Add(nodeIds[i]);

            foreach (int id in set)
            {
                if (id < 0 || id >= tree.Count)
                {
                    plan.Blocked.Add(new BlockedItem
                    {
                        Node = id,
                        Path = "",
                        Reason = DenyReason.OutOfScope,
                        Message = "节点不在本次扫描结果中"
                    });
                    continue;
                }
                if (IsAncestorInSet(tree, id, set)) continue;

                int hitRule;
                bool hasHit = hitOf.TryGetValue(id, out hitRule);
                string tier = hasHit ? rules.Rules[hitRule].TierValue : TierOf(rules, id);
                Rule owner = hasHit ? rules.Rules[hitRule] : null;

                // 用户对整条建议的选择：回收站 / 直接删除 / 不指定
                string forced = (recycleRoots != null && recycleRoots.Contains(id)) ? "recycle" : null;

                bool contentsOnly = hasHit &&
                    (rules.Rules[hitRule].Search == "walk.all" || rules.Rules[hitRule].Search == "walk.files");

                if (contentsOnly)
                {
                    if (tree.IsDir(id))
                    {
                        int[] kids = tree.Children(id);
                        for (int k = 0; k < kids.Length; k++)
                            AddItem(plan, tree, kids[k], tier, permanentLimit, owner, forced);
                    }
                    else
                    {
                        AddItem(plan, tree, id, tier, permanentLimit, owner, forced);
                    }
                    continue;
                }

                AddItem(plan, tree, id, tier, permanentLimit, owner, forced);
            }

            // 升序：先把小的送进回收站，减少中途超配额的概率
            plan.Items.Sort(delegate(PlanItem a, PlanItem b) { return a.Bytes.CompareTo(b.Bytes); });
            return plan;
        }

        private static void AddItem(DeletePlan plan, Tree tree, int id, string tier,
            long permanentLimit, Rule owner, string forcedMode)
        {
            string path = tree.Path(id);
            bool isDir = tree.IsDir(id);

            // 分级为禁止删除的【目录】一律拒绝：整目录删掉会带走应用或系统组件。
            // 单个文件不套这一条——它多半只是继承了上层兜底分级（例如 %LOCALAPPDATA% 整体的 forbidden），
            // 而用户明确勾选的单个文件由后面的路径检查与硬禁止表把关。
            if (tier == Tier.Forbidden && isDir)
            {
                plan.Blocked.Add(new BlockedItem
                {
                    Node = id,
                    Path = path,
                    Reason = DenyReason.ForbiddenTier,
                    Message = Explain(DenyReason.ForbiddenTier)
                });
                return;
            }

            // 规则的 exclude 必须同时作用于计划，否则「只删某类文件」会变成删掉整目录
            if (owner != null && RuleSet.MatchesAnyExclude(owner, path)) return;

            string reason = Safety.CheckPath(path, isDir);
            if (reason != null)
            {
                plan.Blocked.Add(new BlockedItem
                {
                    Node = id,
                    Path = path,
                    Reason = reason,
                    Message = Explain(reason)
                });
                return;
            }

            long bytes = tree.Size[id];
            string mode = forcedMode != null ? forcedMode : DecideMode(tier, bytes, permanentLimit);
            // 超过回收站配额的项进不去回收站，用户选了也没用，如实降级为直接删除
            if (mode == "recycle" && permanentLimit > 0 && bytes > permanentLimit) mode = "permanent";

            plan.Items.Add(new PlanItem
            {
                Node = id,
                Path = path,
                Bytes = bytes,
                IsDir = isDir,
                Mode = mode,
                Tier = tier,
                FileId = tree.FileIdLo[id]
            });
            plan.TotalBytes += bytes;
            if (mode == "permanent") plan.PermanentBytes += bytes;
        }

        /// <summary>
        /// 决定这一项走哪条删除路径。
        /// 缓存类删了会重建，送回收站既慢（约 21 ms/项）又没有恢复价值，直接永久删除；
        /// 用户可能后悔的东西送回收站；超过回收站配额的本来也进不去，只能永久删除。
        /// </summary>
        private static string DecideMode(string tier, long bytes, long permanentLimit)
        {
            if (tier == Tier.Safe) return "permanent";
            if (permanentLimit > 0 && bytes > permanentLimit) return "permanent";
            return "recycle";
        }

        private static string TierOf(RuleSet rules, int id)
        {
            if (rules.RuleOf == null || id >= rules.RuleOf.Length) return Tier.Unknown;
            int ri = rules.RuleOf[id];
            if (ri < 0) return Tier.Unknown;
            return rules.Rules[ri].TierValue;
        }

        private static bool IsAncestorInSet(Tree tree, int id, HashSet<int> set)
        {
            int p = tree.Parent[id];
            int guard = 0;
            while (p > 0 && guard++ < 512)
            {
                if (set.Contains(p)) return true;
                p = tree.Parent[p];
            }
            return false;
        }

        public static string Explain(string reason)
        {
            switch (reason)
            {
                case DenyReason.Wildcard: return "路径含通配符，拒绝执行";
                case DenyReason.NotAbsolute: return "不是本地绝对路径";
                case DenyReason.Protected: return "受系统保护或无访问权限";
                case DenyReason.DenyDir: return "位于禁止删除的系统目录";
                case DenyReason.DenyExt: return "属于不可恢复的文件类型";
                case DenyReason.OutOfScope: return "不在本次扫描结果内";
                case DenyReason.IsDirectory: return "类型与记录不符";
                case DenyReason.NotFound: return "文件已不存在";
                case DenyReason.ReparseInPath: return "路径上存在重解析点，可能被重定向";
                case DenyReason.IdentityChanged: return "文件已被替换，与扫描时不是同一个";
                case DenyReason.TooLarge: return "单项体积超过上限";
                case DenyReason.Root: return "卷根目录不可删除";
                case DenyReason.Metafile: return "NTFS 元文件";
                case DenyReason.SystemFile: return "系统保留文件";
                case DenyReason.AdminRequired: return "需要管理员权限";
                case DenyReason.ForbiddenTier: return "该目录被分级为禁止删除";
                default: return "被安全策略拒绝";
            }
        }

        /// <summary>
        /// 执行清理。SHFileOperation 要求 STA 线程，因此整体跑在专用 STA 线程上；
        /// 具体策略见 DeleteEngine：缓存走永久删除、用户文件走回收站、回收站按批提交。
        /// </summary>
        public static DeleteReport Execute(DeletePlan plan, ExecuteJob job, bool dryRun, bool allToRecycle)
        {
            return DeleteEngine.Run(plan, job, dryRun, allToRecycle);
        }

        /// <summary>在专用 STA 线程上执行，返回后 job.State 已更新。</summary>
        public static DeleteReport ExecuteOnSta(DeletePlan plan, ExecuteJob job, bool dryRun, bool allToRecycle)
        {
            DeleteReport result = null;
            Exception error = null;

            var t = new Thread(delegate()
            {
                try { result = Execute(plan, job, dryRun, allToRecycle); }
                catch (Exception ex) { error = ex; }
            });
            t.IsBackground = true;
            t.SetApartmentState(ApartmentState.STA);
            t.Name = "cleaner-sta";
            t.Start();
            t.Join();

            if (error != null)
            {
                job.State = "error";
                job.Error = error.Message;
                throw error;
            }
            return result;
        }
    }
}