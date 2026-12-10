using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace DiskCleaner.Scan
{
    /// <summary>
    /// NTFS 主文件表（$MFT）直读。
    ///
    /// 目录遍历要为每个目录开一次句柄，全盘 60 秒；MFT 是顺序读一个流，
    /// 一次读几十 MB 就能拿到全部文件的大小、父目录与时间戳。WizTree 快就是这个原因。
    ///
    /// 需要管理员权限（打开 \\.\C: 原始卷）。失败时调用方回退到 Walker，不影响结果正确性。
    /// </summary>
    public static class Mft
    {
        private const uint GENERIC_READ = 0x80000000;
        private const uint FILE_SHARE_RW = 0x00000003;
        private const uint OPEN_EXISTING = 3;
        private const uint FILE_FLAG_SEQUENTIAL_SCAN = 0x08000000;

        private const long FileTimeEpoch = 116444736000000000L;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(
            string lpFileName, uint dwDesiredAccess, uint dwShareMode,
            IntPtr lpSecurityAttributes, uint dwCreationDisposition,
            uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        /// <summary>单次读取的块大小。太小会让 syscall 次数爆炸（这是 144 秒变 11 秒的关键）。</summary>
        private const int ChunkBytes = 8 * 1024 * 1024;

        /// <summary>防护上限：MFT 超过这个体积就不读了，直接回退遍历。</summary>
        private const long MaxMftBytes = 6L * 1024 * 1024 * 1024;

        /// <summary>防护上限：记录数超过这个就不读了。</summary>
        private const int MaxRecords = 6 * 1000 * 1000;

        private sealed class VolumeGeometry
        {
            public int BytesPerSector;
            public int SectorsPerCluster;
            public int ClusterSize;
            public int RecordSize;
            public long MftLcn;
        }

        private struct Extent
        {
            public long Lcn;
            public long Clusters;
        }

        public static bool TryScan(ScanJob job, out string reason)
        {
            reason = null;
            string root = job.Root;
            if (root.Length < 2 || !char.IsLetter(root[0]) || root[1] != ':')
            {
                reason = "不是本地盘路径";
                return false;
            }

            // $MFT 描述的是整个卷，没有「只看某个子目录」的说法。
            // 对子目录用 MFT 会把整盘都算进去，必须回退遍历。
            if (root.TrimEnd('\\').Length != 2)
            {
                reason = "只支持整盘扫描，子目录改用遍历";
                return false;
            }
            string device = @"\\.\" + char.ToUpperInvariant(root[0]) + ":";

            SafeFileHandle handle = CreateFileW(device, GENERIC_READ, FILE_SHARE_RW,
                IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, IntPtr.Zero);
            if (handle.IsInvalid)
            {
                int err = Marshal.GetLastWin32Error();
                handle.Dispose();
                reason = "无法读取原始卷（err " + err + "），需要管理员权限";
                return false;
            }

            try
            {
                using (var fs = new FileStream(handle, FileAccess.Read, ChunkBytes, false))
                {
                    return ScanCore(job, fs, out reason);
                }
            }
            catch (Exception ex)
            {
                reason = ex.GetType().Name + ": " + ex.Message;
                return false;
            }
        }

        private static bool ScanCore(ScanJob job, FileStream fs, out string reason)
        {
            reason = null;

            byte[] boot = ReadAt(fs, 0, 4096);
            var g = new VolumeGeometry();
            g.BytesPerSector = BitConverter.ToUInt16(boot, 0x0B);
            if (g.BytesPerSector < 256) { reason = "引导扇区异常（每扇区字节数）"; return false; }

            int spc = boot[0x0D];
            // >0x80 表示 2^(256-v) 个扇区
            g.SectorsPerCluster = spc > 0x80 ? (int)Math.Pow(2, 256 - spc) : spc;
            if (g.SectorsPerCluster <= 0) { reason = "引导扇区异常（每簇扇区数）"; return false; }
            g.ClusterSize = g.BytesPerSector * g.SectorsPerCluster;

            g.MftLcn = BitConverter.ToInt64(boot, 0x30);

            // 每记录簇数是有符号数：负数表示 2^(-v) 字节
            sbyte cpr = unchecked((sbyte)boot[0x40]);
            g.RecordSize = cpr < 0 ? (int)Math.Pow(2, -cpr) : cpr * g.ClusterSize;
            if (g.RecordSize < 512 || g.RecordSize > 65536) { reason = "记录大小异常: " + g.RecordSize; return false; }

            // ---- 读记录 0，拿 $MFT 自己的 $DATA runlist ----
            byte[] rec0 = ReadAt(fs, g.MftLcn * g.ClusterSize, g.RecordSize);
            if (!ApplyFixup(rec0, g.RecordSize))
            {
                reason = "MFT 记录 0 的修复数组异常";
                return false;
            }

            List<Extent> runs;
            bool hasAttrList;
            if (!ParseMftDataRuns(rec0, g.RecordSize, out runs, out hasAttrList))
            {
                reason = "无法解析 $MFT 的数据段";
                return false;
            }
            if (hasAttrList)
            {
                // $MFT 碎成很多段时属性列表会指向扩展记录，这里不做完整展开，安全回退
                reason = "$MFT 带属性列表，改用遍历模式";
                return false;
            }
            if (runs.Count == 0) { reason = "$MFT 没有数据段"; return false; }

            long totalClusters = 0;
            for (int i = 0; i < runs.Count; i++) totalClusters += runs[i].Clusters;
            long mftBytes = totalClusters * g.ClusterSize;
            if (mftBytes <= 0) { reason = "$MFT 体积为 0"; return false; }
            if (mftBytes > MaxMftBytes) { reason = "$MFT 体积超过上限: " + (mftBytes / 1024 / 1024) + " MB"; return false; }

            int recordCount = (int)(mftBytes / g.RecordSize);
            if (recordCount <= 0 || recordCount > MaxRecords)
            {
                reason = "记录数超过上限: " + recordCount;
                return false;
            }

            job.Phase = "mft";
            job.CurrentPath = "读取主文件表";

            // ---- 第一遍：顺序解析全部记录到平铺数组 ----
            int[] recParent = new int[recordCount];
            long[] recSize = new long[recordCount];
            long[] recAlloc = new long[recordCount];
            long[] recMtime = new long[recordCount];
            int[] recNameOff = new int[recordCount];
            int[] recNameLen = new int[recordCount];
            byte[] recFlags = new byte[recordCount];
            int[] recBase = new int[recordCount];
            bool[] recHasData = new bool[recordCount];
            /// <summary>每个记录自己带的 $DATA 段占用的字节数（含压缩/稀疏的洞处理）。</summary>
            long[] recRunBytes = new long[recordCount];
            byte[] recSpecial = new byte[recordCount];
            /// <summary>扩展记录贡献给基础记录的字节数。大文件的 $DATA 常常横跨很多段，必须累加。</summary>
            long[] extraRunBytes = new long[recordCount];

            for (int i = 0; i < recordCount; i++) { recParent[i] = -1; recBase[i] = -1; }

            var arena = new char[1 << 20];
            int arenaUsed = 0;

            byte[] buffer = new byte[ChunkBytes];
            long recordIndex = 0;
            long processed = 0;

            for (int r = 0; r < runs.Count && !job.CancelRequested; r++)
            {
                long runOffsetBytes = runs[r].Lcn * g.ClusterSize;
                long runBytes = runs[r].Clusters * g.ClusterSize;

                long done = 0;
                while (done < runBytes && !job.CancelRequested)
                {
                    int want = (int)Math.Min(ChunkBytes, runBytes - done);
                    fs.Seek(runOffsetBytes + done, SeekOrigin.Begin);
                    int got = ReadFull(fs, buffer, want);
                    if (got <= 0) break;

                    for (int off = 0; off + g.RecordSize <= got; off += g.RecordSize)
                    {
                        if (recordIndex >= recordCount) break;
                        int ri = (int)recordIndex++;
                        processed++;

                        if (buffer[off] != (byte)'F' || buffer[off + 1] != (byte)'I' ||
                            buffer[off + 2] != (byte)'L' || buffer[off + 3] != (byte)'E')
                            continue;

                        ushort usaOff = BitConverter.ToUInt16(buffer, off + 0x04);
                        ushort usaCnt = BitConverter.ToUInt16(buffer, off + 0x06);
                        if (!FixupInPlace(buffer, off, g.RecordSize, usaOff, usaCnt)) continue;

                        ushort flags = BitConverter.ToUInt16(buffer, off + 0x16);
                        if ((flags & 0x01) == 0) continue; // 未使用记录

                        bool isDir = (flags & 0x02) != 0;

                        // 遍历属性
                        int attrOff = BitConverter.ToUInt16(buffer, off + 0x14);
                        int limit = off + g.RecordSize - 8;

                        long bestSize = 0, bestAlloc = 0;
                        long segRunBytes = 0;
                        bool segSpecial = false;
                        bool haveName = false;
                        bool haveData = false;
                        long parentRec = -1;
                        int nameOff = 0, nameLen = 0;
                        long mtime = 0;

                        int cur = off + attrOff;
                        while (cur < limit)
                        {
                            uint type = BitConverter.ToUInt32(buffer, cur + 0x00);
                            if (type == 0xFFFFFFFF) break;
                            uint len = BitConverter.ToUInt32(buffer, cur + 0x04);
                            if (len < 16 || cur + len > off + g.RecordSize) break;
                            byte nonResident = buffer[cur + 0x08];
                            byte nameLength = buffer[cur + 0x09];

                            if (type == 0x30 && nonResident == 0 && nameLength == 0)
                            {
                                // $FILE_NAME，优先取 Win32/POSIX 命名空间
                                int vOff = BitConverter.ToUInt16(buffer, cur + 0x14);
                                int vLen = (int)BitConverter.ToUInt32(buffer, cur + 0x10);
                                int b = cur + vOff;
                                if (vOff > 0 && vLen >= 66 && b + vLen <= off + g.RecordSize)
                                {
                                    long parentRef = BitConverter.ToInt64(buffer, b + 0);
                                    long parent = parentRef & 0xFFFFFFFFFFFFL;
                                    byte nameSpace = buffer[b + 65];
                                    int nlen = buffer[b + 64];
                                    if (nlen > 0 && b + 66 + nlen * 2 <= off + g.RecordSize &&
                                        (nameSpace == 1 || nameSpace == 3 || !haveName))
                                    {
                                        // 存进字符池
                                        int need = nlen;
                                        if (arenaUsed + need > arena.Length)
                                        {
                                            int cap = arena.Length;
                                            while (cap < arenaUsed + need) cap *= 2;
                                            var bigger = new char[cap];
                                            Array.Copy(arena, bigger, arenaUsed);
                                            arena = bigger;
                                        }
                                        for (int k = 0; k < nlen; k++)
                                            arena[arenaUsed + k] = (char)BitConverter.ToUInt16(buffer, b + 66 + k * 2);

                                        nameOff = arenaUsed;
                                        nameLen = nlen;
                                        arenaUsed += nlen;
                                        parentRec = parent;
                                        long al = BitConverter.ToInt64(buffer, b + 16);
                                        mtime = al > FileTimeEpoch ? (al - FileTimeEpoch) / 10000L : 0;
                                        haveName = true;
                                    }
                                }
                            }
                            else if (type == 0x80 && nameLength == 0)
                            {
                                // 未命名 $DATA。注意：大文件的 $DATA 可能被拆成多段存放在扩展记录里，
                                // 只有 lowestVcn == 0 的那一段带有效的 dataSize / allocatedSize，
                                // 取到后续段会读到无效值（表现为体积为 0 或离谱的占用）。
                                if (nonResident == 0)
                                {
                                    long v = BitConverter.ToUInt32(buffer, cur + 0x10);
                                    if (!haveData || v > bestSize) { bestSize = v; bestAlloc = v; haveData = true; }
                                }
                                else
                                {
                                    long lowVcn = BitConverter.ToInt64(buffer, cur + 0x10);
                                    bool hasHole;
                                    long segBytes = SumRunClusters(buffer, cur, (int)len, g.ClusterSize, out hasHole);
                                    // CompressionUnit 只占 1 字节，后面是 3 字节 padding，按 16 位读会读到垃圾
                                    byte compUnit = buffer[cur + 0x22];
                                    long headerAlloc = BitConverter.ToInt64(buffer, cur + 0x28);
                                    if (headerAlloc < 0) headerAlloc = 0;

                                    // 压缩或稀疏文件的 AllocatedSize 是 VCN 跨度，只能用 runlist 实际簇数；
                                    // 普通文件的 AllocatedSize 带簇对齐，比 runlist 更准。
                                    if (compUnit != 0 || hasHole) segSpecial = true;
                                    if (segBytes > 0) segRunBytes += segBytes;

                                    if (lowVcn == 0)
                                    {
                                        // dataSize / allocatedSize 只有第一段有效
                                        long dataSize = BitConverter.ToInt64(buffer, cur + 0x30);
                                        if (dataSize < 0) dataSize = 0;
                                        if (!haveData || dataSize > bestSize)
                                        {
                                            bestSize = dataSize;
                                            bestAlloc = headerAlloc;
                                            haveData = true;
                                        }
                                    }
                                }
                            }

                            cur += (int)len;
                        }

                        // 扩展记录（baseRecord != 0）本身不是目录项，但它可能带着被拆出来的 $DATA 段。
                        // 先把体积登记到基础记录名下，然后【绝不】把它当目录项——
                        // 否则同一份数据会在树里出现两次，总量凭空翻倍。
                        long baseRef = BitConverter.ToInt64(buffer, off + 0x20) & 0xFFFFFFFFFFFFL;
                        if (baseRef != 0)
                        {
                            // 扩展记录：登记到自己的槽位，稍后由 extSize 字典并回基础记录；
                            // 它的 runlist 字节累加到 extraRunBytes[base]，因为大文件会横跨多段。
                            if (segRunBytes > 0 && baseRef < recordCount)
                                extraRunBytes[baseRef] += segRunBytes;
                            if (segSpecial && baseRef < recordCount) recSpecial[baseRef] = 1;
                            if (haveData)
                            {
                                recBase[ri] = (int)baseRef;
                                recHasData[ri] = true;
                                recSize[ri] = bestSize;
                                recAlloc[ri] = bestAlloc;
                            }
                            continue;
                        }

                        if (!haveName || parentRec < 0) continue;

                        recParent[ri] = (int)parentRec;
                        recSize[ri] = isDir ? 0 : bestSize;
                        recAlloc[ri] = isDir ? 0 : bestAlloc;
                        recRunBytes[ri] = isDir ? 0 : segRunBytes;
                        if (segSpecial && !isDir) recSpecial[ri] = 1;
                        recHasData[ri] = haveData && !isDir;
                        recMtime[ri] = mtime;
                        recNameOff[ri] = nameOff;
                        recNameLen[ri] = nameLen;
                        recFlags[ri] = (byte)(isDir ? NodeFlags.Dir : 0);
                    }

                    done += got;
                    job.Nodes = processed;
                    job.CurrentPath = "解析主文件表 " + (processed / 10000) + " 万条记录";
                }
            }

            if (job.CancelRequested) { job.State = "cancelled"; return true; }

            // 把扩展记录里带出的尺寸并回基础记录（只有第一段带有效的 dataSize）
            var extSize = new Dictionary<int, long>();
            var extAlloc = new Dictionary<int, long>();
            for (int i = 0; i < recordCount; i++)
            {
                if (recBase[i] <= 0 || !recHasData[i]) continue;
                long prev;
                if (!extSize.TryGetValue(recBase[i], out prev) || recSize[i] > prev)
                {
                    extSize[recBase[i]] = recSize[i];
                    extAlloc[recBase[i]] = recAlloc[i];
                }
            }

            // ---- 第二遍：按父链铺成树 ----
            BuildTree(job, recordCount, recParent, recSize, recAlloc, recMtime,
                recNameOff, recNameLen, recFlags, recHasData, extSize, extAlloc, extraRunBytes,
                recRunBytes, recSpecial, arena, arenaUsed);

            job.Phase = "mft-done";
            return true;
        }

        private static void BuildTree(ScanJob job, int recordCount,
            int[] recParent, long[] recSize, long[] recAlloc, long[] recMtime,
            int[] recNameOff, int[] recNameLen, byte[] recFlags, bool[] recHasData,
            Dictionary<int, long> extSize, Dictionary<int, long> extAlloc, long[] extraRunBytes,
            long[] recRunBytes, byte[] recSpecial, char[] arena, int arenaUsed)
        {
            Tree tree = job.Tree;
            int rootRecord = 5; // $Root

            int[] treeIdOf = new int[recordCount];
            for (int i = 0; i < recordCount; i++) treeIdOf[i] = -1;

            // 根：单独建，名字用 "C:\"
            treeIdOf[rootRecord] = 0;

            // 迭代扩张，直到没有新节点可挂。轮数 = 目录深度，通常 10-20 轮
            int placed = 1;
            bool progress = true;
            var guard = 0;
            while (progress && guard++ < 200 && !job.CancelRequested)
            {
                progress = false;
                for (int rec = 16; rec < recordCount; rec++) // 0-15 是 NTFS 元文件
                {
                    if (treeIdOf[rec] >= 0) continue;
                    int p = recParent[rec];
                    if (p < 0 || p >= recordCount) continue;
                    int parentTree = treeIdOf[p];
                    if (parentTree < 0) continue;

                    string name = new string(arena, recNameOff[rec], recNameLen[rec]);
                    long sz = recHasData[rec] ? recSize[rec] : (extSize.ContainsKey(rec) ? extSize[rec] : 0);
                    long al;
                    if (recSpecial[rec] != 0)
                    {
                        // 压缩文件的 header 是压缩后大小（偏小），稀疏文件的 header 是 VCN 跨度（偏大）；
                        // runlist 实际簇数在两种情况下都接近真值。取两者较小者最稳。
                        long runAl = recRunBytes[rec] + extraRunBytes[rec];
                        long hdrAl = recAlloc[rec] > 0 ? recAlloc[rec] : (extAlloc.ContainsKey(rec) ? extAlloc[rec] : 0);
                        if (hdrAl > 0 && runAl > 0) al = Math.Min(hdrAl, runAl);
                        else al = hdrAl > 0 ? hdrAl : runAl;
                    }
                    else al = recAlloc[rec] > 0 ? recAlloc[rec] : (extAlloc.ContainsKey(rec) ? extAlloc[rec] : 0);
                    int id = tree.Add(parentTree, name, sz, al, recMtime[rec], recFlags[rec]);
                    tree.FileIdLo[id] = rec;
                    treeIdOf[rec] = id;
                    placed++;
                    progress = true;
                }
                job.Nodes = tree.Count;
                job.CurrentPath = "构建目录树 " + tree.Count + " 项";
            }

            // 父链断掉的（孤儿）单独归一类，不静默丢弃
            int orphanNode = -1;
            for (int rec = 16; rec < recordCount; rec++)
            {
                if (treeIdOf[rec] >= 0) continue;
                if (recParent[rec] < 0) continue; // 根本没名字
                if (orphanNode < 0)
                    orphanNode = tree.Add(0, "<orphaned>", 0, 0, 0, NodeFlags.Dir);
                string name = new string(arena, recNameOff[rec], recNameLen[rec]);
                long osz = recHasData[rec] ? recSize[rec] : (extSize.ContainsKey(rec) ? extSize[rec] : 0);
                long oal;
                if (recSpecial[rec] != 0)
                {
                    long runAl2 = recRunBytes[rec] + extraRunBytes[rec];
                    long hdrAl2 = recAlloc[rec] > 0 ? recAlloc[rec] : (extAlloc.ContainsKey(rec) ? extAlloc[rec] : 0);
                    if (hdrAl2 > 0 && runAl2 > 0) oal = Math.Min(hdrAl2, runAl2);
                    else oal = hdrAl2 > 0 ? hdrAl2 : runAl2;
                }
                else oal = recAlloc[rec] > 0 ? recAlloc[rec] : (extAlloc.ContainsKey(rec) ? extAlloc[rec] : 0);
                int id = tree.Add(orphanNode, name, osz, oal, recMtime[rec], recFlags[rec]);
                tree.FileIdLo[id] = rec;
            }

            tree.DedupedLinks = 0;
            tree.DedupedBytes = 0;
        }

        // ---------------------------------------------------------------- 解析辅助

        /// <summary>
        /// 按 runlist 求实际占用字节数。offset 字段宽度为 0 表示稀疏洞（不占簇），不计入。
        /// </summary>
        private static long SumRunClusters(byte[] buf, int attrStart, int attrLen, int clusterSize, out bool hasHole)
        {
            hasHole = false;
            int mpOff = BitConverter.ToUInt16(buf, attrStart + 0x20);
            int p = attrStart + mpOff;
            int end = attrStart + attrLen;
            if (mpOff <= 0 || p >= end || end > buf.Length) return 0;

            long clusters = 0;
            int guard = 0;
            while (p < end && guard++ < 4096)
            {
                byte hdr = buf[p];
                if (hdr == 0) break;
                int lenBytes = hdr & 0x0F;
                int offBytes = (hdr >> 4) & 0x0F;
                p++;
                if (lenBytes == 0 || p + lenBytes + offBytes > end) break;

                long count = 0;
                for (int i = 0; i < lenBytes; i++) count |= (long)buf[p++] << (8 * i);

                if (offBytes > 0)
                {
                    p += offBytes;
                    if (count > 0) clusters += count;
                }
                else if (count > 0) hasHole = true; // 稀疏洞
            }
            if (clusters <= 0) return 0;
            return clusters * clusterSize;
        }

        /// <summary>解析记录里 $MFT 自己的未命名 $DATA，得到物理段列表。</summary>
        private static bool ParseMftDataRuns(byte[] rec, int recordSize, out List<Extent> runs, out bool hasAttrList)
        {
            runs = new List<Extent>();
            hasAttrList = false;

            int attrOff = BitConverter.ToUInt16(rec, 0x14);
            int cur = attrOff;
            int limit = recordSize - 8;

            while (cur < limit)
            {
                uint type = BitConverter.ToUInt32(rec, cur);
                if (type == 0xFFFFFFFF) break;
                uint len = BitConverter.ToUInt32(rec, cur + 4);
                if (len < 16 || cur + len > recordSize) break;

                if (type == 0x20) hasAttrList = true; // $ATTRIBUTE_LIST

                if (type == 0x80)
                {
                    byte nonResident = rec[cur + 8];
                    byte nameLen = rec[cur + 9];
                    if (nonResident == 1 && nameLen == 0)
                    {
                        int mpOff = BitConverter.ToUInt16(rec, cur + 0x20);
                        int p = cur + mpOff;
                        int end = cur + (int)len;

                        long lcn = 0;
                        while (p < end && p < recordSize)
                        {
                            byte hdr = rec[p];
                            if (hdr == 0) break;
                            int lenBytes = hdr & 0x0F;
                            int offBytes = (hdr >> 4) & 0x0F;
                            p++;

                            long count = 0;
                            for (int i = 0; i < lenBytes && p < recordSize; i++) count |= (long)rec[p++] << (8 * i);

                            long delta = 0;
                            if (offBytes > 0)
                            {
                                for (int i = 0; i < offBytes && p < recordSize; i++) delta |= (long)rec[p++] << (8 * i);
                                // 有符号扩展
                                if ((delta & (1L << (8 * offBytes - 1))) != 0)
                                    delta -= 1L << (8 * offBytes);
                                lcn += delta;
                            }
                            // offBytes == 0 表示稀疏洞，只占 VCN 不对应簇

                            if (offBytes > 0 && count > 0)
                            {
                                var e = new Extent();
                                e.Lcn = lcn;
                                e.Clusters = count;
                                runs.Add(e);
                            }
                        }
                    }
                    return true;
                }

                cur += (int)len;
            }
            return false;
        }

        private static bool ApplyFixup(byte[] rec, int recordSize)
        {
            ushort usaOff = BitConverter.ToUInt16(rec, 0x04);
            ushort usaCnt = BitConverter.ToUInt16(rec, 0x06);
            return FixupInPlace(rec, 0, recordSize, usaOff, usaCnt);
        }

        /// <summary>
        /// 应用更新序列（fixup）。每个扇区尾部 2 字节被替换成 USN，
        /// 真正的内容在 USA 里；不补回去读到的字段会损坏。
        /// </summary>
        private static bool FixupInPlace(byte[] buf, int baseOff, int recordSize, int usaOff, int usaCnt)
        {
            if (usaCnt <= 1) return true;
            int usaStart = baseOff + usaOff;
            if (usaStart + usaCnt * 2 > baseOff + recordSize) return false;
            if (usaStart + usaCnt * 2 > buf.Length) return false;

            int sectorSize = recordSize / (usaCnt - 1);
            if (sectorSize < 2 || sectorSize * (usaCnt - 1) != recordSize) return false;

            ushort usn = BitConverter.ToUInt16(buf, usaStart);
            for (int i = 1; i < usaCnt; i++)
            {
                int sectorEnd = baseOff + i * sectorSize - 2;
                if (sectorEnd + 2 > buf.Length) return false;
                // 位置上的值应该等于 USN；不相等说明记录已损坏，跳过比读错好
                if (BitConverter.ToUInt16(buf, sectorEnd) != usn) return false;
                buf[sectorEnd] = buf[usaStart + i * 2];
                buf[sectorEnd + 1] = buf[usaStart + i * 2 + 1];
            }
            return true;
        }

        private static byte[] ReadAt(FileStream fs, long offset, int count)
        {
            var buf = new byte[count];
            fs.Seek(offset, SeekOrigin.Begin);
            int got = ReadFull(fs, buf, count);
            if (got < count) throw new IOException("读取原始卷失败，期望 " + count + " 字节，实际 " + got);
            return buf;
        }

        private static int ReadFull(FileStream fs, byte[] buf, int count)
        {
            int total = 0;
            while (total < count)
            {
                int n = fs.Read(buf, total, count - total);
                if (n <= 0) break;
                total += n;
            }
            return total;
        }
    }
}
