using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using DiskCleaner.Scan;

namespace DiskCleaner.Clean
{
    public sealed class MoveItem
    {
        public int Node;
        public string Path;
        public string Name;
        public long Bytes;
        public string Kind;      // video | image | audio | archive | other
    }

    public sealed class MoveJob
    {
        public string JobId;
        public volatile string State;     // running | done | error
        public volatile string Current;
        public int Done;
        public int Total;
        public long CopiedBytes;
        public long TotalBytes;
        public string ReportId;
        public string Error;
        public volatile bool CancelRequested;
    }

    public sealed class MoveResult
    {
        public string ReportId;
        public long CopiedBytes;
        public long ElapsedMs;
        public string TargetRoot;
        public readonly List<MovedItem> Copied = new List<MovedItem>();
        public readonly List<FailedItem> Failed = new List<FailedItem>();
        public readonly List<FailedItem> Skipped = new List<FailedItem>();
    }

    public sealed class MovedItem
    {
        public string From;
        public string To;
        public long Bytes;
    }

    /// <summary>
    /// C 盘搬家：把可以放在别处的个人文件（视频、照片、音乐、压缩包）搬到另一个盘。
    /// 只搬文件，不搬目录、不碰应用。
    /// 流程是「复制 → 校验字节数 → 删除源文件」，任何一步不对就保留源文件并记录原因。
    /// </summary>
    public static class Mover
    {
        public static readonly string[] VideoExt =
            { ".mp4", ".mkv", ".avi", ".mov", ".wmv", ".flv", ".webm", ".m4v", ".ts", ".mpg", ".mpeg", ".rmvb" };
        public static readonly string[] ImageExt =
            { ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".heic", ".raw", ".cr2", ".nef", ".arw", ".dng", ".tif", ".tiff", ".webp", ".psd" };
        public static readonly string[] AudioExt =
            { ".mp3", ".flac", ".wav", ".aac", ".m4a", ".ogg", ".wma", ".ape" };
        public static readonly string[] ArchiveExt =
            { ".zip", ".7z", ".rar", ".iso", ".tar", ".gz", ".xz", ".bz2" };

        public static string KindOf(string path)
        {
            string ext = Path.GetExtension(path).ToLowerInvariant();
            if (Contains(VideoExt, ext)) return "video";
            if (Contains(ImageExt, ext)) return "image";
            if (Contains(AudioExt, ext)) return "audio";
            if (Contains(ArchiveExt, ext)) return "archive";
            return "other";
        }

        public static bool IsMovableExt(string path)
        {
            return KindOf(path) != "other";
        }

        private static bool Contains(string[] arr, string v)
        {
            for (int i = 0; i < arr.Length; i++) if (arr[i] == v) return true;
            return false;
        }

        /// <summary>应用与系统目录里的文件一律不当候选，避免"搬家"把程序搬坏。</summary>
        public static bool IsApplicationArea(string path)
        {
            string lower = path.ToLowerInvariant();
            string[] blocked =
            {
                "\\windows\\", "\\program files\\", "\\program files (x86)\\", "\\programdata\\",
                "\\appdata\\", "\\$recycle.bin\\", "\\system volume information\\"
            };
            for (int i = 0; i < blocked.Length; i++)
                if (lower.IndexOf(blocked[i], StringComparison.Ordinal) >= 0) return true;
            if (lower.EndsWith("\\windows") || lower.EndsWith("\\program files")) return true;
            return false;
        }

        /// <summary>
        /// 目标目录的落点：<目标盘>\DiskCleaner\<C 盘相对路径>，保留原有目录结构，
        /// 便于用户之后自己找回来，也避免同名文件互相覆盖。
        /// </summary>
        public static string DestinationFor(string targetRoot, string sourcePath, string sourceRoot)
        {
            string rel;
            if (sourcePath.StartsWith(sourceRoot, StringComparison.OrdinalIgnoreCase))
                rel = sourcePath.Substring(sourceRoot.Length);
            else
                rel = Path.GetFileName(sourcePath);
            rel = rel.TrimStart('\\');
            if (rel.Length == 0) rel = Path.GetFileName(sourcePath);
            return Path.Combine(targetRoot, rel);
        }

        private static string UniquePath(string dest)
        {
            if (!File.Exists(dest)) return dest;
            string dir = Path.GetDirectoryName(dest);
            string baseName = Path.GetFileNameWithoutExtension(dest);
            string ext = Path.GetExtension(dest);
            for (int i = 1; i < 10000; i++)
            {
                string cand = Path.Combine(dir, baseName + " (" + i + ")" + ext);
                if (!File.Exists(cand)) return cand;
            }
            return dest;
        }

        private static void CopyVerified(string source, string dest)
        {
            string dir = Path.GetDirectoryName(dest);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

            const int BufferSize = 1024 * 1024;
            using (var src = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read, BufferSize))
            using (var dst = new FileStream(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None, BufferSize))
            {
                src.CopyTo(dst, BufferSize);
            }

            long srcLen = new FileInfo(source).Length;
            long dstLen = new FileInfo(dest).Length;
            if (srcLen != dstLen)
                throw new IOException("复制后大小不一致（源 " + srcLen + " 字节，目标 " + dstLen + " 字节）");

            try
            {
                var st = File.GetLastWriteTimeUtc(source);
                File.SetLastWriteTimeUtc(dest, st);
            }
            catch { }
        }

        public static MoveResult Run(List<MoveItem> items, string targetRoot, string sourceRoot,
            MoveJob job, bool deleteSource)
        {
            var result = new MoveResult { ReportId = "m" + DateTime.UtcNow.Ticks.ToString(), TargetRoot = targetRoot };
            var sw = Stopwatch.StartNew();
            job.Total = items.Count;
            job.Done = 0;
            job.State = "running";

            long totalBytes = 0;
            for (int i = 0; i < items.Count; i++) totalBytes += items[i].Bytes;
            job.TotalBytes = totalBytes;

            if (items.Count == 0)
            {
                job.State = "done";
                job.ReportId = result.ReportId;
                return result;
            }

            var gate = new object();
            Parallel.ForEach(items,
                new ParallelOptions { MaxDegreeOfParallelism = 4 },
                delegate(MoveItem it)
                {
                    if (job.CancelRequested) return;

                    job.Current = it.Path;
                    try
                    {
                        if (!File.Exists(it.Path))
                        {
                            lock (gate) { result.Skipped.Add(new FailedItem { Path = it.Path, Reason = "NOT_FOUND", Message = "源文件已不存在" }); }
                            Interlocked.Increment(ref job.Done);
                            return;
                        }

                        string dest = UniquePath(DestinationFor(targetRoot, it.Path, sourceRoot));
                        CopyVerified(it.Path, dest);

                        if (deleteSource)
                        {
                            try
                            {
                                File.SetAttributes(it.Path, FileAttributes.Normal);
                                File.Delete(it.Path);
                            }
                            catch (Exception ex)
                            {
                                // 复制成功但删不掉源文件：如实报告，源文件保留，用户不会丢数据
                                lock (gate)
                                {
                                    result.Copied.Add(new MovedItem { From = it.Path, To = dest, Bytes = it.Bytes });
                                    result.Failed.Add(new FailedItem
                                    {
                                        Path = it.Path,
                                        Reason = "SOURCE_NOT_DELETED",
                                        Message = "已复制到目标盘，但源文件删除失败：" + ex.Message
                                    });
                                }
                                Interlocked.Add(ref job.CopiedBytes, it.Bytes);
                                Interlocked.Increment(ref job.Done);
                                return;
                            }
                        }

                        lock (gate) { result.Copied.Add(new MovedItem { From = it.Path, To = dest, Bytes = it.Bytes }); }
                        Interlocked.Add(ref job.CopiedBytes, it.Bytes);
                    }
                    catch (UnauthorizedAccessException ex)
                    {
                        lock (gate) { result.Failed.Add(new FailedItem { Path = it.Path, Reason = "ACCESS_DENIED", Code = 5, Message = ex.Message }); }
                    }
                    catch (IOException ex)
                    {
                        lock (gate) { result.Failed.Add(new FailedItem { Path = it.Path, Reason = "IO_ERROR", Code = 0, Message = ex.Message }); }
                    }
                    catch (Exception ex)
                    {
                        lock (gate) { result.Failed.Add(new FailedItem { Path = it.Path, Reason = "ERROR", Code = 0, Message = ex.Message }); }
                    }
                    Interlocked.Increment(ref job.Done);
                });

            sw.Stop();
            result.ElapsedMs = sw.ElapsedMilliseconds;
            result.CopiedBytes = Interlocked.Read(ref job.CopiedBytes);
            job.ReportId = result.ReportId;
            job.State = "done";
            return result;
        }
    }
}
