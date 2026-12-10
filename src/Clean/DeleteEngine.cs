using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace DiskCleaner.Clean
{
    /// <summary>
    /// 删除执行引擎。
    /// 关键取舍来自实测：SHFileOperation 逐条调用约 93 ms/项，批量约 21 ms/项，
    /// 而普通文件永久删除只要 0.4-0.9 ms/项。所以：
    ///   - 可重建的缓存（tier = safe）走永久删除，快两个数量级且没有损失；
    ///   - 用户可能后悔的东西（大文件、旧安装包、下载）走回收站；
    ///   - 回收站按批提交，一批一个 shell 调用。
    /// allToRecycle = true 时全部走回收站，慢但最保守，留给想反悔的用户。
    /// </summary>
    public static class DeleteEngine
    {
        private const int RecycleBatchSize = 200;

        public static DeleteReport Run(DeletePlan plan, ExecuteJob job, bool dryRun, bool allToRecycle)
        {
            var report = new DeleteReport { ReportId = "r" + DateTime.UtcNow.Ticks.ToString() };
            var sw = Stopwatch.StartNew();

            job.Total = plan.Items.Count;
            job.Done = 0;
            job.State = "running";
            if (plan.Items.Count == 0)
            {
                job.State = "done";
                job.ReportId = report.ReportId;
                report.ElapsedMs = 0;
                return report;
            }

            job.Phase = "check";

            // ---- 1 预检：路径与身份复核。这一步是每项都做的，开销在几十微秒级 ----
            var permanent = new List<PlanItem>(plan.Items.Count);
            var recycle = new List<PlanItem>(plan.Items.Count);

            for (int i = 0; i < plan.Items.Count; i++)
            {
                if (job.CancelRequested) break;

                PlanItem it = plan.Items[i];
                job.Current = it.Path;

                string reason = Safety.Check(it.Path, it.IsDir, it.FileId);
                if (reason != null)
                {
                    report.Skipped.Add(new FailedItem
                    {
                        Path = it.Path,
                        Reason = reason,
                        Code = 0,
                        Message = Explain(reason)
                    });
                    Interlocked.Increment(ref job.Done);
                    continue;
                }

                if (dryRun)
                {
                    report.Deleted.Add(new DeletedItem { Path = it.Path, Bytes = it.Bytes, Mode = "dryrun" });
                    Interlocked.Add(ref job.FreedBytes, it.Bytes);
                    Interlocked.Increment(ref job.Done);
                    continue;
                }

                string mode = allToRecycle ? "recycle" : it.Mode;
                if (mode == "recycle") recycle.Add(it);
                else permanent.Add(it);
            }

            job.Phase = "delete";

            // ---- 2 永久删除：并行。目录递归删除也是一次调用，天然更快 ----
            if (permanent.Count > 0 && !job.CancelRequested)
            {
                var gate = new object();
                Parallel.ForEach(permanent,
                    new ParallelOptions { MaxDegreeOfParallelism = Math.Max(2, Environment.ProcessorCount) },
                    delegate(PlanItem it)
                    {
                        job.Current = it.Path;
                        try
                        {
                            Cleaner.DeletePermanently(it.Path, it.IsDir);
                            lock (gate) { report.Deleted.Add(new DeletedItem { Path = it.Path, Bytes = it.Bytes, Mode = "permanent" }); }
                            Interlocked.Add(ref job.FreedBytes, it.Bytes);
                        }
                        catch (UnauthorizedAccessException ex)
                        {
                            lock (gate) { report.Failed.Add(new FailedItem { Path = it.Path, Reason = "ACCESS_DENIED", Code = 5, Message = ex.Message }); }
                        }
                        catch (DirectoryNotFoundException ex)
                        {
                            lock (gate) { report.Skipped.Add(new FailedItem { Path = it.Path, Reason = "NOT_FOUND", Code = 3, Message = ex.Message }); }
                        }
                        catch (FileNotFoundException ex)
                        {
                            lock (gate) { report.Skipped.Add(new FailedItem { Path = it.Path, Reason = "NOT_FOUND", Code = 2, Message = ex.Message }); }
                        }
                        catch (IOException ex)
                        {
                            lock (gate) { report.Skipped.Add(new FailedItem { Path = it.Path, Reason = "IN_USE", Code = 32, Message = ex.Message }); }
                        }
                        catch (Exception ex)
                        {
                            lock (gate) { report.Failed.Add(new FailedItem { Path = it.Path, Reason = "ERROR", Code = 0, Message = ex.Message }); }
                        }
                        Interlocked.Increment(ref job.Done);
                    });
            }

            // ---- 3 回收站：分批提交，调用后再逐项核对是否真的消失了 ----
            if (recycle.Count > 0 && !job.CancelRequested)
            {
                for (int start = 0; start < recycle.Count; start += RecycleBatchSize)
                {
                    if (job.CancelRequested) break;

                    int take = Math.Min(RecycleBatchSize, recycle.Count - start);
                    var chunk = new List<PlanItem>(take);
                    var paths = new List<string>(take);
                    for (int i = 0; i < take; i++)
                    {
                        chunk.Add(recycle[start + i]);
                        paths.Add(recycle[start + i].Path);
                    }

                    job.Current = chunk[0].Path;
                    int rc = Cleaner.RecycleBatch(paths);

                    for (int i = 0; i < chunk.Count; i++)
                    {
                        PlanItem it = chunk[i];
                        bool stillThere = it.IsDir ? Directory.Exists(it.Path) : File.Exists(it.Path);
                        if (!stillThere)
                        {
                            report.Deleted.Add(new DeletedItem { Path = it.Path, Bytes = it.Bytes, Mode = "recycle" });
                            Interlocked.Add(ref job.FreedBytes, it.Bytes);
                        }
                        else
                        {
                            report.Failed.Add(new FailedItem
                            {
                                Path = it.Path,
                                Reason = "RECYCLE_FAILED",
                                Code = rc,
                                Message = "送回收站未成功 (0x" + rc.ToString("X") + ")，文件仍在原处"
                            });
                        }
                        Interlocked.Increment(ref job.Done);
                    }
                }
            }

            sw.Stop();
            report.ElapsedMs = sw.ElapsedMilliseconds;
            report.FreedBytes = Interlocked.Read(ref job.FreedBytes);
            job.ReportId = report.ReportId;
            job.State = job.CancelRequested ? "done" : "done";
            return report;
        }

        private static string Explain(string reason)
        {
            return Cleaner.Explain(reason);
        }
    }
}
