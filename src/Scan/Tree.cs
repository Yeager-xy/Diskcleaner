using System;
using System.Collections.Generic;

namespace DiskCleaner.Scan
{
    public static class NodeFlags
    {
        public const byte Dir = 1;
        public const byte Unreadable = 2;
        public const byte Reparse = 4;
        /// <summary>硬链接的第二次及以后出现：大小已算在别处，本节点计 0。</summary>
        public const byte HardLinkDup = 8;
        public const byte Skipped = 16;
    }

    /// <summary>
    /// 平铺数组的目录树。用索引代替对象引用，100 万节点约 60-90 MB。
    /// 不存完整路径，按父链回溯。节点在构造顺序上一定是 DFS 前序，
    /// 因此倒序扫描一遍即可完成自底向上的聚合。
    /// </summary>
    public sealed class Tree
    {
        public readonly List<int> Parent = new List<int>(1 << 16);
        public readonly List<int> FirstChild = new List<int>(1 << 16);
        public readonly List<int> NextSibling = new List<int>(1 << 16);
        public readonly List<int> LastChild = new List<int>(1 << 16);
        public readonly List<int> NameOff = new List<int>(1 << 16);
        public readonly List<int> NameLen = new List<int>(1 << 16);
        public readonly List<long> Size = new List<long>(1 << 16);
        public readonly List<long> Alloc = new List<long>(1 << 16);
        public readonly List<long> Mtime = new List<long>(1 << 16);
        public readonly List<long> Files = new List<long>(1 << 16);
        public readonly List<long> Dirs = new List<long>(1 << 16);
        public readonly List<byte> Flags = new List<byte>(1 << 16);
        /// <summary>NTFS 文件 id 的低 64 位（MFT 记录号）。删除前做身份复核用，目录为 0。</summary>
        public readonly List<long> FileIdLo = new List<long>(1 << 16);

        private char[] _arena = new char[1 << 16];
        private int _arenaUsed;

        public int Count { get { return Parent.Count; } }
        public long TotalFiles;
        public long TotalDirs;
        public long Unreadable;
        public long DedupedLinks;
        public long DedupedBytes;

        /// <param name="rootLabel">0 号节点的显示名，形如 "C:\" 或 "C:\Users"。</param>
        public Tree(string rootLabel)
        {
            if (string.IsNullOrEmpty(rootLabel)) rootLabel = "\\";
            Add(-1, rootLabel, 0, 0, 0, NodeFlags.Dir);
        }

        public int Add(int parent, string name, long size, long alloc, long mtime, byte flags)
        {
            int id = Parent.Count;
            int off = _arenaUsed;
            int len = name.Length;
            EnsureArena(len);
            for (int i = 0; i < len; i++) _arena[_arenaUsed++] = name[i];

            Parent.Add(parent);
            NameOff.Add(off);
            NameLen.Add(len);
            Size.Add(size);
            Alloc.Add(alloc);
            Mtime.Add(mtime);
            Files.Add(0);
            Dirs.Add(0);
            Flags.Add(flags);
            FileIdLo.Add(0);
            FirstChild.Add(-1);
            NextSibling.Add(-1);
            LastChild.Add(-1);

            if (parent >= 0)
            {
                int last = LastChild[parent];
                if (last < 0) FirstChild[parent] = id;
                else NextSibling[last] = id;
                LastChild[parent] = id;
            }
            return id;
        }

        private void EnsureArena(int extra)
        {
            if (_arenaUsed + extra <= _arena.Length) return;
            int cap = _arena.Length;
            while (cap < _arenaUsed + extra) cap *= 2;
            char[] bigger = new char[cap];
            Array.Copy(_arena, bigger, _arenaUsed);
            _arena = bigger;
        }

        public string Name(int id)
        {
            int off = NameOff[id];
            int len = NameLen[id];
            if (len == 0) return string.Empty;
            return new string(_arena, off, len);
        }

        /// <summary>根节点路径形如 "C:\"，其余按父链拼接。</summary>
        public string Path(int id)
        {
            if (id == 0) return Name(0);
            var stack = new List<int>(16);
            int cur = id;
            while (cur > 0) { stack.Add(cur); cur = Parent[cur]; }
            string root = Name(0);
            var sb = new System.Text.StringBuilder(root, 128);
            for (int i = stack.Count - 1; i >= 0; i--)
            {
                sb.Append(Name(stack[i]));
                if (i > 0) sb.Append('\\');
            }
            return sb.ToString();
        }

        public bool IsDir(int id) { return (Flags[id] & NodeFlags.Dir) != 0; }

        /// <summary>
        /// 自底向上聚合。节点按 DFS 前序创建，倒序遍历保证子节点先于父节点累加。
        /// </summary>
        public void Aggregate()
        {
            int n = Count;
            for (int i = n - 1; i > 0; i--)
            {
                int p = Parent[i];
                if (p < 0) continue;
                Size[p] += Size[i];
                Alloc[p] += Alloc[i];
                Files[p] += Files[i];
                Dirs[p] += Dirs[i];
                if (IsDir(i)) { Files[p] += 0; Dirs[p] += 1; }
                else Files[p] += 1;
            }
            TotalFiles = Files[0];
            TotalDirs = Dirs[0];
        }

        /// <summary>子节点索引数组，未排序。</summary>
        public int[] Children(int id)
        {
            int n = 0;
            for (int c = FirstChild[id]; c >= 0; c = NextSibling[c]) n++;
            int[] arr = new int[n];
            int k = 0;
            for (int c = FirstChild[id]; c >= 0; c = NextSibling[c]) arr[k++] = c;
            return arr;
        }

        public int ChildCount(int id)
        {
            int n = 0;
            for (int c = FirstChild[id]; c >= 0; c = NextSibling[c]) n++;
            return n;
        }

        /// <summary>按指定口径排序后的子节点索引数组。</summary>
        public int[] ChildrenSorted(int id, string sort, bool desc)
        {
            int[] arr = Children(id);
            Comparison<int> cmp = null;
            switch (sort)
            {
                case "name":
                    cmp = delegate(int a, int b)
                    {
                        int r = string.Compare(Name(a), Name(b), StringComparison.OrdinalIgnoreCase);
                        return desc ? -r : r;
                    };
                    break;
                case "mtime":
                    cmp = delegate(int a, int b)
                    {
                        int r = Mtime[a].CompareTo(Mtime[b]);
                        return desc ? -r : r;
                    };
                    break;
                case "files":
                    cmp = delegate(int a, int b)
                    {
                        int r = Files[a].CompareTo(Files[b]);
                        return desc ? -r : r;
                    };
                    break;
                case "alloc":
                    cmp = delegate(int a, int b)
                    {
                        int r = Alloc[a].CompareTo(Alloc[b]);
                        return desc ? -r : r;
                    };
                    break;
                default: // size
                    cmp = delegate(int a, int b)
                    {
                        int r = Size[a].CompareTo(Size[b]);
                        if (r == 0) r = string.Compare(Name(a), Name(b), StringComparison.OrdinalIgnoreCase);
                        return desc ? -r : r;
                    };
                    break;
            }
            Array.Sort(arr, cmp);
            return arr;
        }

        /// <summary>全局最按大小的 N 个文件（不递归查子，用一次扫描换一次 O(n)）。</summary>
        public int[] LargestFiles(int top)
        {
            var heap = new List<int>(top + 1);
            int n = Count;
            for (int i = 1; i < n; i++)
            {
                if (IsDir(i)) continue;
                if (Size[i] <= 0) continue;
                if (heap.Count < top)
                {
                    heap.Add(i);
                    if (heap.Count == top) SortDesc(heap);
                }
                else if (Size[i] > Size[heap[heap.Count - 1]])
                {
                    heap[heap.Count - 1] = i;
                    SortDesc(heap);
                }
            }
            return heap.ToArray();
        }

        private void SortDesc(List<int> list)
        {
            list.Sort(delegate(int a, int b) { return Size[b].CompareTo(Size[a]); });
        }
    }
}
