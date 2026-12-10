using System;
using System.Threading;

namespace DiskCleaner.Scan
{
    /// <summary>
    /// 一次扫描的可变状态。扫描线程写，HTTP 线程读，
    /// 所以跨线程字段用 volatile / Interlocked，数值统计允许轻微滞后（只用于进度显示）。
    /// </summary>
    public sealed class ScanJob
    {
        public string ScanId;
        public string Root;
        public string Phase = "walk";

        // 跨线程可见性
        public volatile string State;
        public volatile string CurrentPath;
        public volatile bool CancelRequested;

        public long Nodes;      // 已创建结点数（进度用）
        public long Files;

        // 并行路径下由 Interlocked 累加，对外只读
        public long UnreadableRaw;
        public long ReparseSkippedRaw;
        public long DedupedLinksRaw;
        public long DedupedBytesRaw;

        public long Unreadable { get { return Interlocked.Read(ref UnreadableRaw); } }
        public long ReparseSkipped { get { return Interlocked.Read(ref ReparseSkippedRaw); } }
        public long DedupedLinks { get { return Interlocked.Read(ref DedupedLinksRaw); } }
        public long DedupedBytes { get { return Interlocked.Read(ref DedupedBytesRaw); } }

        public long Bytes;

        public volatile string LastError;
        /// <summary>引擎选择的说明（例如为什么没用 MFT）。不要与 LastError 混用，否则会被目录错误覆盖。</summary>
        public volatile string Note;
        public volatile string Error;
        public long StartedAtMs;
        public long ElapsedMs;

        public Tree Tree;

        public ScanJob(string root)
        {
            Root = root;
            State = "idle";
            StartedAtMs = Environment.TickCount;
        }

        /// <summary>扫描开始时把根结点数据清零，避免复用 job 时带上旧值。</summary>
        public void ResetCounters()
        {
            Interlocked.Exchange(ref UnreadableRaw, 0);
            Interlocked.Exchange(ref ReparseSkippedRaw, 0);
            Interlocked.Exchange(ref DedupedLinksRaw, 0);
            Interlocked.Exchange(ref DedupedBytesRaw, 0);
            Nodes = 0;
            Files = 0;
            Bytes = 0;
        }

        public void MarkDone()
        {
            ElapsedMs = Environment.TickCount - StartedAtMs;
            State = "done";
        }

        public void MarkError(string message)
        {
            Error = message;
            ElapsedMs = Environment.TickCount - StartedAtMs;
            State = "error";
        }
    }
}
