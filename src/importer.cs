// SCID Drills database importer: reads a chess database once and writes the app's own indexed copy.
//
//   importer.exe <database.si5> <output folder> <keys file> [threads] [memory MB]
//   importer.exe --find <database folder> <keys file> <position key> <pieces> <castling rights> <threads>
//
// refdb.py compiles this with Windows' built-in C# compiler (so C# 5 only), runs it, and reads the
// result; the file formats are described there. The source is only ever read. Progress goes to
// standard output as one JSON object per line, ending with a "done" or an "error" line.
//
// Two stages: every game is decoded and copied ("read"), then the copy is replayed several times,
// each pass collecting the positions in one slice of the key range, sorting them, and writing the
// ones that enough games reached ("index"). The passes keep memory low without temporary files.
//
// --find replays an imported database to find the one or two games that reached a rarer position.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class Program {
    public const int MinGames = 3;        // positions reached by fewer games aren't indexed
    public const int TopFrom = 5000;      // positions with this many games store their top-rated ones
    public const int TopCount = 50;

    static int Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            if (args.Length == 7 && args[0] == "--find") {
                Keys.Load(args[2]);
                var found = new Finder(args[1], args[3], args[4]).Run(int.Parse(args[5]), int.Parse(args[6]), MinGames - 1);
                Progress.Line("{\"done\":true,\"games\":[" + string.Join(",", found) + "]}");
                return 0;
            }
            if (args.Length < 3) throw new ArgumentException("usage: importer <database.si5> <output folder> <keys file> [threads] [memory MB]");
            int threads = args.Length > 3 ? int.Parse(args[3]) : Math.Max(1, Environment.ProcessorCount / 2);
            int memory = args.Length > 4 ? int.Parse(args[4]) : 640;
            try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch (Exception) { }
            Keys.Load(args[2]);
            var clock = Stopwatch.StartNew();
            var reader = new ScidReader(args[0], args[1], threads);
            reader.Run();
            double readSeconds = clock.Elapsed.TotalSeconds;
            var index = new IndexBuilder(args[1], reader.Games, reader.Plies, threads, memory);
            index.Run();
            Progress.Line("{\"done\":true,\"games\":" + reader.Games.Count + ",\"plies\":" + reader.Plies
                + ",\"indexed_games\":" + index.IndexedGames + ",\"positions\":" + index.Positions
                + ",\"skipped\":{\"engine\":" + reader.Engine + ",\"custom_start\":" + reader.CustomStart
                + ",\"deleted\":" + reader.Deleted + ",\"empty\":" + reader.Empty + ",\"unreadable\":" + reader.Unreadable
                + "},\"passes\":" + index.Passes + ",\"read_seconds\":" + Progress.Num(readSeconds)
                + ",\"seconds\":" + Progress.Num(clock.Elapsed.TotalSeconds)
                + ",\"peak_mb\":" + Process.GetCurrentProcess().PeakPagedMemorySize64 / 1000000 + "}");
            return 0;
        } catch (Exception e) {
            var inner = e is AggregateException && e.InnerException != null ? e.InnerException : e;
            Progress.Line("{\"error\":\"" + Progress.Escape(inner.Message) + "\"}");
            return 1;
        }
    }

    /// Runs body(0..count-1), one thread each; the first exception is thrown again here.
    public static void Parallel(int count, Action<int> body) {
        Exception failure = null;
        var threads = new Thread[count];
        for (int i = 0; i < count; i++) {
            int n = i;
            threads[i] = new Thread(delegate() {
                try { body(n); } catch (Exception e) { Interlocked.CompareExchange(ref failure, e, null); Failed = true; }
            });
            threads[i].IsBackground = true;
            threads[i].Start();
        }
        foreach (var t in threads) t.Join();
        if (failure != null) throw new AggregateException(failure);
    }

    public static volatile bool Failed;   // another thread hit an error: stop waiting for it
}

static class Progress {
    static readonly object Gate = new object();
    static readonly Stopwatch Since = Stopwatch.StartNew();
    static long last = -1000;

    public static string Num(double v) { return v.ToString("0.0000", CultureInfo.InvariantCulture); }

    public static string Escape(string s) {
        var sb = new StringBuilder();
        foreach (char ch in s) {
            if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
            else if (ch < 32) sb.Append(' ');
            else sb.Append(ch);
        }
        return sb.ToString();
    }

    public static void Line(string s) {
        lock (Gate) {
            try { Console.Out.WriteLine(s); Console.Out.Flush(); }
            catch (IOException) { Environment.Exit(2); }   // the app that asked for this is gone
        }
    }

    /// At most four lines a second, however often it's called
    public static void Report(string stage, long done, long total) {
        lock (Gate) {
            if (Since.ElapsedMilliseconds - last < 250 && done < total) return;
            last = Since.ElapsedMilliseconds;
            Line("{\"stage\":\"" + stage + "\",\"done\":" + done + ",\"total\":" + total + "}");
        }
    }
}

/// The Polyglot hash keys, handed over by the app so both sides number positions the same way
static unsafe class Keys {
    public static readonly ulong* Table = (ulong*)Marshal.AllocHGlobal(781 * 8);
    public const int Castle = 768, EnPassant = 772, WhiteToMove = 780;

    public static void Load(string path) {
        var raw = File.ReadAllBytes(path);
        if (raw.Length != 781 * 8) throw new InvalidDataException("The keys file is damaged");
        for (int i = 0; i < 781; i++) Table[i] = BitConverter.ToUInt64(raw, i * 8);
    }

    /// piece: type 1-6 (pawn to king), plus 8 for Black
    public static ulong Piece(int piece, int square) {
        return Table[64 * (((piece & 7) - 1) * 2 + (piece < 8 ? 1 : 0)) + square];
    }
}

/// What each game adds to the statistics, kept in memory while the index is built
class GameTable {
    public int Count;
    public ushort[] Plies = new ushort[1 << 16];
    public byte[] Cell = new byte[1 << 16];        // rating band, period and result; NoCell: no result
    public ushort[] RatingSum = new ushort[1 << 16]; // both ratings added up, 0 if either is missing
    public const byte NoCell = 255;

    public void Add(ushort plies, byte cell, ushort sum) {
        if (Count == Plies.Length) {
            int size = Count + Count / 2;
            Array.Resize(ref Plies, size);
            Array.Resize(ref Cell, size);
            Array.Resize(ref RatingSum, size);
        }
        Plies[Count] = plies;
        Cell[Count] = cell;
        RatingSum[Count++] = sum;
    }

    /// 5 bands (unrated, under 2200, 2200+, 2400+, 2600+) x 17 periods (undated, to 1954, then five
    /// years each, the last from 2025 on) x 3 results (White, Black, draw)
    public static byte CellOf(int whiteElo, int blackElo, int year, int result) {
        if (result < 1 || result > 3) return NoCell;
        int sum = whiteElo > 0 && blackElo > 0 ? whiteElo + blackElo : 0;
        int band = sum == 0 ? 0 : sum >= 5200 ? 4 : sum >= 4800 ? 3 : sum >= 4400 ? 2 : 1;
        int period = year == 0 ? 0 : year < 1955 ? 1 : Math.Min(16, (year - 1955) / 5 + 2);
        return (byte)((band * 17 + period) * 3 + result - 1);
    }
}

/// A chess program's name, as databases write it. People are "Surname, First name", so a name with a
/// comma is never one; the bare program names only count from the years when programs had them.
static class EngineNames {
    static readonly Regex Certain = new Regex(@"\bx64\b|\d ?CPU\b|^comp(uter)?\b|^[A-Za-z][\w .-]* v?\d+\.\d+\w*$|"
        + @"^(stockfish|komodo|houdini|rybka|leela|lc0|alphazero|deep (blue|thought|fritz|junior|shredder)|cray blitz|"
        + @"chess ?(tiger|genius|master)|gambit tiger|rebel-tiger|pro deo)\b", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    static readonly Regex Bare = new Regex(@"^(fritz|junior|shredder|hiarcs|rebel|nimzo|crafty|gandalf|zappa|naum|critter|"
        + @"hannibal|gull|fruit|toga|sjeng|mephisto|belle|hitech|socrates|m-chess|zarkov|hydra|brutus|senpai|kaissa|novag|"
        + @"saitek)( (x|\d)\w*)?$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    /// 0 a person, 1 a program, 2 a program if the game is recent enough
    public static byte Kind(string name) {
        if (name.IndexOf(',') >= 0) return 0;
        return Certain.IsMatch(name) ? (byte)1 : Bare.IsMatch(name) ? (byte)2 : (byte)0;
    }

    public static bool Is(byte kind, int year) { return kind == 1 || kind == 2 && year >= 1975; }
}

/// Reads a SCID 5 database: .si5 (56 bytes a game), .sg5 (the moves) and .sn5 (the names)
unsafe class ScidReader {
    public readonly GameTable Games = new GameTable();
    public long Plies, Engine, CustomStart, Deleted, Empty, Unreadable;

    const int Block = 8192, IndexBytes = 56, RecordBytes = 40;
    readonly string basePath, outDir;
    readonly int threads;
    readonly long total;
    byte[] playerKind;
    int[] nameCounts;
    // Blocks are decoded in parallel and written in order
    readonly object gate = new object();
    long nextBlock, writeBlock;
    FileStream gamesOut, movesOut;

    public ScidReader(string si5, string outDir, int threads) {
        basePath = si5.EndsWith(".si5", StringComparison.OrdinalIgnoreCase) ? si5.Substring(0, si5.Length - 4) : si5;
        this.outDir = outDir;
        this.threads = threads;
        foreach (var ext in new[] { ".si5", ".sg5", ".sn5" })
            if (!File.Exists(basePath + ext)) throw new FileNotFoundException("Missing " + Path.GetFileName(basePath) + ext);
        long size = new FileInfo(basePath + ".si5").Length;
        if (size == 0) throw new InvalidDataException("The database has no games");
        if (size % IndexBytes != 0) throw new InvalidDataException("This isn't a SCID 5 database, or it's still being written");
        total = size / IndexBytes;
        if (total > int.MaxValue) throw new InvalidDataException("The database has too many games");
    }

    static FileStream OpenSource(string path) {
        return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16);
    }

    static void ReadFully(FileStream f, byte[] buffer, int count) {
        int at = 0;
        while (at < count) {
            int n = f.Read(buffer, at, count - at);
            if (n <= 0) throw new EndOfStreamException("The database ends early: is it still being copied?");
            at += n;
        }
    }

    public void Run() {
        Progress.Report("read", 0, total);
        Names();
        using (gamesOut = new FileStream(Path.Combine(outDir, "games.bin"), FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20))
        using (movesOut = new FileStream(Path.Combine(outDir, "moves.bin"), FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20))
            Program.Parallel(threads, delegate { Work(); });
        if (Games.Count == 0) throw new InvalidDataException("No readable games in this database");
    }

    /// Names are numbered per kind in the order they appear: players, events, sites, rounds
    void Names() {
        var raw = File.ReadAllBytes(basePath + ".sn5");
        var files = new[] { "players.bin", "events.bin", "sites.bin", "rounds.bin" };
        var spans = new List<long>[4];
        for (int i = 0; i < 4; i++) spans[i] = new List<long>();
        long p = 0;
        while (p < raw.Length) {
            ulong v = 0;
            int shift = 0;
            byte b;
            do {
                if (p >= raw.Length || shift > 35) throw new InvalidDataException("The names file is damaged");
                b = raw[p++];
                v |= (ulong)(b & 127) << shift;
                shift += 7;
            } while (b > 127);
            long length = (long)(v >> 3);
            int kind = (int)(v & 7);
            if (p + length > raw.Length) throw new InvalidDataException("The names file is damaged");
            if (kind < 4) spans[kind].Add(p << 24 | length);
            p += length;
        }
        nameCounts = new int[4];
        playerKind = new byte[spans[0].Count];
        for (int k = 0; k < 4; k++) {
            nameCounts[k] = spans[k].Count;
            using (var w = new BinaryWriter(new FileStream(Path.Combine(outDir, files[k]), FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20))) {
                w.Write((uint)spans[k].Count);
                uint at = 0;
                foreach (long s in spans[k]) { w.Write(at); at += (uint)(s & 0xffffff); }
                w.Write(at);
                for (int i = 0; i < spans[k].Count; i++) {
                    int from = (int)(spans[k][i] >> 24), length = (int)(spans[k][i] & 0xffffff);
                    w.Write(raw, from, length);
                    if (k == 0) playerKind[i] = EngineNames.Kind(Encoding.UTF8.GetString(raw, from, length));
                }
            }
        }
    }

    void Work() {
        var idx = new byte[Block * IndexBytes];
        var rec = new byte[Block * RecordBytes];
        var moves = new ushort[1 << 20];
        var data = new byte[1 << 20];
        var cells = new byte[Block];
        var sums = new ushort[Block];
        var plies = new ushort[Block];
        var decoder = new ScidMoves();
        using (var si = OpenSource(basePath + ".si5"))
        using (var sg = OpenSource(basePath + ".sg5")) {
            long sgSize = sg.Length;
            while (!Program.Failed) {
                long block = Interlocked.Increment(ref nextBlock) - 1;
                long first = block * Block;
                if (first >= total) return;
                int count = (int)Math.Min(Block, total - first);
                si.Position = first * IndexBytes;
                ReadFully(si, idx, count * IndexBytes);
                int kept = 0, used = 0;
                long engine = 0, custom = 0, deleted = 0, empty = 0, unreadable = 0;
                fixed (byte* I = idx) {
                    // A block's games usually sit together in the .sg5: read them in one go if they do
                    long lo = long.MaxValue, hi = 0;
                    for (int g = 0; g < count; g++) {
                        uint* w = (uint*)(I + g * IndexBytes);
                        long off = Offset(w);
                        lo = Math.Min(lo, off);
                        hi = Math.Max(hi, off + (w[8] >> 15));
                    }
                    bool together = hi <= sgSize && hi - lo <= 32L << 20;
                    if (together) Fill(sg, ref data, lo, (int)(hi - lo));
                    for (int g = 0; g < count; g++) {
                        uint* w = (uint*)(I + g * IndexBytes);
                        int year = (int)((w[5] & 0xfffff) >> 9);
                        uint white = w[0] & 0xfffffff, black = w[1] & 0xfffffff;
                        if ((w[7] & 8) != 0) { deleted++; continue; }
                        if (white < playerKind.Length && EngineNames.Is(playerKind[white], year)
                            || black < playerKind.Length && EngineNames.Is(playerKind[black], year)) { engine++; continue; }
                        long off = Offset(w);
                        int length = (int)(w[8] >> 15);
                        if (off + length > sgSize) { unreadable++; continue; }
                        if (!together) Fill(sg, ref data, off, length);
                        int from = together ? (int)(off - lo) : 0;
                        if (used + 65536 > moves.Length) Array.Resize(ref moves, moves.Length * 2);
                        int n;
                        fixed (byte* D = data)
                        fixed (ushort* M = moves)
                            n = decoder.Decode(D + from, D + from + length, M + used, 65000);
                        if (n == ScidMoves.Custom) { custom++; continue; }
                        if (n == ScidMoves.Bad) { unreadable++; continue; }
                        if (n == 0) { empty++; continue; }
                        int we = (int)(w[5] >> 20), be = (int)(w[6] >> 20), result = (int)((w[11] >> 16) & 3);
                        fixed (byte* R = rec) {
                            byte* r = R + kept * RecordBytes;
                            *(ulong*)r = (ulong)used;            // made absolute when the block is written
                            *(uint*)(r + 8) = Name(white, 0);
                            *(uint*)(r + 12) = Name(black, 0);
                            *(uint*)(r + 16) = Name(w[2] & 0xfffffff, 1);
                            *(uint*)(r + 20) = Name(w[3], 2);
                            *(uint*)(r + 24) = w[5] & 0xfffff;   // year << 9 | month << 5 | day
                            *(ushort*)(r + 28) = (ushort)we;
                            *(ushort*)(r + 30) = (ushort)be;
                            *(ushort*)(r + 32) = (ushort)n;
                            r[34] = (byte)result;
                            r[35] = 0;
                            *(uint*)(r + 36) = Name(w[4] & 0x7fffffff, 3);
                        }
                        cells[kept] = GameTable.CellOf(we, be, year, result);
                        sums[kept] = (ushort)(we > 0 && be > 0 ? we + be : 0);
                        plies[kept++] = (ushort)n;
                        used += n;
                    }
                }
                lock (gate) {
                    while (writeBlock != block) {
                        if (Program.Failed) return;
                        Monitor.Wait(gate, 200);
                    }
                    fixed (byte* R = rec)
                        for (int i = 0; i < kept; i++) *(ulong*)(R + i * RecordBytes) += (ulong)Plies;
                    gamesOut.Write(rec, 0, kept * RecordBytes);
                    var bytes = new byte[used * 2];
                    Buffer.BlockCopy(moves, 0, bytes, 0, bytes.Length);
                    movesOut.Write(bytes, 0, bytes.Length);
                    for (int i = 0; i < kept; i++) Games.Add(plies[i], cells[i], sums[i]);
                    Plies += used;
                    Engine += engine; CustomStart += custom; Deleted += deleted; Empty += empty; Unreadable += unreadable;
                    writeBlock++;
                    Monitor.PulseAll(gate);
                }
                Progress.Report("read", Math.Min(total, first + count), total);
            }
        }
    }

    uint Name(uint id, int kind) { return id < nameCounts[kind] ? id : uint.MaxValue; }

    static long Offset(uint* w) { return ((long)(w[8] & 0x7fff) << 32) + w[9]; }

    static void Fill(FileStream f, ref byte[] data, long from, int length) {
        if (data.Length < length + 64) data = new byte[length + length / 4 + 64];
        f.Position = from;
        ReadFully(f, data, length);
        Array.Clear(data, length, 64);
    }
}

/// Decodes one game's moves from the .sg5: tags, a flags byte, then a byte a move (two for a queen's
/// diagonal): which piece, by its place in the side's list, and where it goes. Variations are read
/// past, never kept. Each kept move is from | to << 6 | promotion piece << 12.
unsafe class ScidMoves {
    public const int Custom = -1, Bad = -2;

    [StructLayout(LayoutKind.Sequential)]
    struct State {
        public fixed byte Board[64];    // piece on each square: type 1-6, plus 8 for Black
        public fixed byte List[32];     // each side's pieces, by list place
        public fixed byte Place[64];    // each square's list place
        public int White, Black, Side;  // piece counts, side to move
    }

    static readonly int[] Knight = { 0, -17, -15, -10, -6, 6, 10, 15, 17 }, King = { 0, -9, -8, -7, -1, 1, 7, 8, 9 };
    static readonly int[] PawnStep = { 7, 8, 9, 7, 8, 9, 7, 8, 9, 7, 8, 9, 7, 8, 9, 16 };
    static readonly int[] PawnPromo = { 0, 0, 0, 5, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2, 0 };
    static readonly int[] StartFile = { 4, 0, 1, 2, 3, 5, 6, 7 }, StartType = { 6, 4, 2, 3, 5, 3, 2, 4 };

    byte* p, end;
    ushort* output;
    int written, limit;
    bool failed, sawVariation;

    public int Decode(byte* from, byte* to, ushort* moves, int max) {
        p = from;
        end = to;
        while (p < end) {
            int tag = *p++;
            if (tag == 0) break;
            if (tag == 255) { p += 3; continue; }
            if (tag <= 240) p += tag;
            if (p >= end) return Bad;
            p += *p + 1;
        }
        if (p >= end) return Bad;
        if ((*p++ & 1) != 0) return Custom;
        byte* first = p;
        output = moves;
        limit = max;
        written = 0;
        failed = sawVariation = false;
        State s;
        Setup(&s);
        Walk(&s, true, false, 0);
        if (sawVariation && !failed) {
            // Again, this time remembering the position before each move: that's where variations start
            p = first;
            written = 0;
            Setup(&s);
            Walk(&s, true, true, 0);
        }
        return failed ? Bad : written;
    }

    static void Setup(State* s) {
        for (int i = 0; i < 64; i++) s->Board[i] = 0;
        for (int side = 0; side < 2; side++)
            for (int i = 0; i < 16; i++) {
                int sq = i < 8 ? StartFile[i] + 56 * side : (side == 1 ? 48 : 8) + i - 8;
                s->List[side * 16 + i] = (byte)sq;
                s->Place[sq] = (byte)i;
                s->Board[sq] = (byte)((i < 8 ? StartType[i] : 1) | side << 3);
            }
        s->White = s->Black = 16;
        s->Side = 0;
    }

    void Walk(State* s, bool main, bool careful, int depth) {
        State before = default(State);
        bool moved = false;
        while (p < end && !failed) {
            int b = *p++, piece = b >> 4, code = b & 15;
            if (piece == 0 && code > 10) {
                if (code == 15) { p = end; return; }
                if (code == 14) { if (main) failed = true; return; }
                if (code == 11) p++;
                else if (code == 13) {
                    if (!careful) { sawVariation = true; return; }
                    if (!moved || depth > 60) { failed = true; return; }
                    State branch = before;
                    Walk(&branch, false, true, depth + 1);
                }
                continue;
            }
            if (careful) before = *s;
            int move = Play(s, piece, code);
            moved = true;
            if (move < 0) return;
            if (!main) continue;
            if (move == 0 || written == limit) {   // a null move: the game's own moves stop here
                p = end;
                return;
            }
            output[written++] = (ushort)move;
        }
    }

    /// The move played on s, 0 for a null move, or -1 (and failed) if the data makes no sense
    int Play(State* s, int piece, int code) {
        int side = s->Side, count = side == 0 ? s->White : s->Black;
        if (piece >= count) { failed = true; return -1; }
        byte* list = s->List + side * 16;
        int from = list[piece], pc = s->Board[from], type = pc & 7, to, promo = 0, rookFrom = -1, rookTo = -1;
        if (type == 6) {
            if (code == 0) { s->Side ^= 1; return 0; }
            if (code == 9) { to = from - 2; rookFrom = from - 4; rookTo = from - 1; }
            else if (code == 10) { to = from + 2; rookFrom = from + 3; rookTo = from + 1; }
            else to = from + King[code];
        }
        else if (type == 2) { if (code > 8) { failed = true; return -1; } to = from + Knight[code]; }
        else if (type == 4) to = code >= 8 ? (from & 7) + (code - 8) * 8 : (from & 56) + code;
        else if (type == 3) { int d = (code & 7) - (from & 7); to = code >= 8 ? from - 7 * d : from + 9 * d; }
        else if (type == 5) {
            if (code >= 8) to = (from & 7) + (code - 8) * 8;
            else if (code != (from & 7)) to = (from & 56) + code;
            else to = *p++ - 64;
        }
        else {
            to = side == 1 ? from - PawnStep[code] : from + PawnStep[code];
            promo = PawnPromo[code];
        }
        if ((uint)to > 63 || to == from || rookFrom != -1 && (from & 7) != 4) { failed = true; return -1; }
        int taken = to;
        if (type == 1 && s->Board[to] == 0 && ((to ^ from) & 7) != 0) {
            taken = side == 1 ? to + 8 : to - 8;
            if ((uint)taken > 63) { failed = true; return -1; }
        }
        int victim = s->Board[taken];
        if (victim != 0) {
            if (victim >> 3 == side || (victim & 7) == 6) { failed = true; return -1; }
            int other = side ^ 1, place = s->Place[taken], last = other == 0 ? --s->White : --s->Black;
            byte moved = s->List[other * 16 + last];
            s->List[other * 16 + place] = moved;
            s->Place[moved] = (byte)place;
            s->Board[taken] = 0;
        }
        s->Board[from] = 0;
        s->Board[to] = (byte)(promo != 0 ? promo | side << 3 : pc);
        list[piece] = (byte)to;
        s->Place[to] = (byte)piece;
        if (rookFrom >= 0) {
            if (s->Board[rookFrom] != (4 | side << 3)) { failed = true; return -1; }
            s->Board[rookTo] = s->Board[rookFrom];
            s->Board[rookFrom] = 0;
            int place = s->Place[rookFrom];
            list[place] = (byte)rookTo;
            s->Place[rookTo] = (byte)place;
        }
        s->Side ^= 1;
        return from | to << 6 | promo << 12;
    }
}

/// Plays stored moves on a 64-square board (piece type 1-6, plus 8 for Black), keeping the Polyglot key
static unsafe class Replayer {
    /// Castling rights left after a move from or to each square; bits: White K-side 1, Q-side 2, Black 4 and 8
    public static readonly byte[] KeepRights = new byte[64];

    static Replayer() {
        for (int i = 0; i < 64; i++) KeepRights[i] = 15;
        KeepRights[4] = 12; KeepRights[7] = 14; KeepRights[0] = 13;
        KeepRights[60] = 3; KeepRights[63] = 11; KeepRights[56] = 7;
    }

    /// Sets up the starting position and returns its key
    public static ulong Start(byte* first) {
        ulong startKey = Keys.Table[Keys.WhiteToMove];
        var back = new[] { 4, 2, 3, 5, 6, 3, 2, 4 };
        for (int i = 0; i < 64; i++) {
            int rank = i >> 3;
            first[i] = (byte)(rank == 0 ? back[i] : rank == 1 ? 1 : rank == 6 ? 9 : rank == 7 ? back[i & 7] + 8 : 0);
            if (first[i] != 0) startKey ^= Keys.Piece(first[i], i);
        }
        for (int i = 0; i < 4; i++) startKey ^= Keys.Table[Keys.Castle + i];
        return startKey;
    }

    /// One move. The position's full key is key ^ ep: en passant only counts for one move.
    public static void Step(byte* board, int mv, ref ulong key, ref ulong ep, ref int rights, byte* keep) {
        int f = mv & 63, t = (mv >> 6) & 63, promo = mv >> 12, pc = board[f], type = pc & 7, dead = board[t];
        ep = 0;
        if (dead != 0) key ^= Keys.Piece(dead, t);
        else if (type == 1 && ((f ^ t) & 7) != 0) {     // en passant
            int sq = (f & 56) | (t & 7);
            key ^= Keys.Piece(board[sq], sq);
            board[sq] = 0;
        }
        board[f] = 0;
        int put = promo != 0 ? promo | (pc & 8) : pc;
        board[t] = (byte)put;
        key ^= Keys.Piece(pc, f) ^ Keys.Piece(put, t) ^ Keys.Table[Keys.WhiteToMove];
        if (type == 6 && (f - t == 2 || t - f == 2)) {
            int rf = t > f ? f + 3 : f - 4, rt = (f + t) / 2, rook = board[rf];
            board[rf] = 0;
            board[rt] = (byte)rook;
            key ^= Keys.Piece(rook, rf) ^ Keys.Piece(rook, rt);
        } else if (type == 1 && (f - t == 16 || t - f == 16)) {
            int enemy = pc ^ 8, file = t & 7;           // counts only if a pawn stands ready
            if (file > 0 && board[t - 1] == enemy || file < 7 && board[t + 1] == enemy) ep = Keys.Table[Keys.EnPassant + file];
        }
        int left = rights & keep[f] & keep[t];
        if (left != rights) {
            for (int i = 0, gone = rights ^ left; i < 4; i++) if ((gone >> i & 1) != 0) key ^= Keys.Table[Keys.Castle + i];
            rights = left;
        }
    }
}

/// Finds the games that reached one position, for those too rare to be in the index. A game is given up
/// as soon as it can't get there any more: a pawn the position has at home moved, castling it still
/// allows is gone, or fewer pieces or pawns are left. That skips nearly everything after the opening.
unsafe class Finder {
    const int Record = 40, Batch = 1 << 15;
    readonly string dir;
    readonly ulong target;
    readonly byte[] want = new byte[64];
    readonly List<int> found = new List<int>();

    public Finder(string dir, string key, string pieces) {
        this.dir = dir;
        target = ulong.Parse(key, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        if (pieces.Length != 64) throw new ArgumentException("bad position");
        for (int i = 0; i < 64; i++) {
            int type = "pnbrqk".IndexOf(char.ToLowerInvariant(pieces[i])) + 1;
            want[i] = (byte)(type == 0 ? 0 : char.IsLower(pieces[i]) ? type | 8 : type);
        }
    }

    /// Stops at `limit` games: an indexed position is never looked up here
    public List<int> Run(int rightsWanted, int threads, int limit) {
        long count = new FileInfo(Path.Combine(dir, "games.bin")).Length / Record;
        using (var games = new Mapped(Path.Combine(dir, "games.bin"))) using (var moves = new Mapped(Path.Combine(dir, "moves.bin"))) {
            int batch = -1;
            Program.Parallel(threads, delegate {
                long b;
                while (!Program.Failed && (b = Interlocked.Increment(ref batch)) * Batch < count) {
                    Search(games.At, (ushort*)moves.At, (int)(b * Batch), (int)Math.Min(count, (b + 1) * Batch), rightsWanted, limit);
                    lock (found) if (found.Count >= limit) return;
                }
            });
        }
        found.Sort();
        if (found.Count > limit) found.RemoveRange(limit, found.Count - limit);
        return found;
    }

    void Search(byte* games, ushort* moves, int from, int to, int rightsWanted, int limit) {
        byte* board = stackalloc byte[64];
        byte* first = stackalloc byte[64];
        byte* home = stackalloc byte[64];       // squares whose pawn hasn't moved in the position
        int* need = stackalloc int[16];         // pieces per side (0 and 8), pawns per side (1 and 9)
        int* have = stackalloc int[16];
        ulong startKey = Replayer.Start(first);
        for (int i = 0; i < 16; i++) need[i] = 0;
        for (int i = 0; i < 64; i++) {
            home[i] = (byte)((first[i] & 7) == 1 && want[i] == first[i] ? 1 : 0);
            if (want[i] == 0) continue;
            need[want[i] & 8]++;
            if ((want[i] & 7) == 1) need[want[i]]++;
        }
        fixed (byte* keep = Replayer.KeepRights)
        for (int g = from; g < to; g++) {
            byte* record = games + (long)g * Record;
            if (record[34] == 0) continue;      // no result: not counted anywhere
            ushort* m = moves + *(long*)record;
            int n = *(ushort*)(record + 32), rights = 15;
            for (int i = 0; i < 8; i++) ((ulong*)board)[i] = ((ulong*)first)[i];
            have[0] = have[8] = 16;
            have[1] = have[9] = 8;
            ulong key = startKey, ep = 0;
            for (int ply = 0; ; ply++) {
                if ((key ^ ep) == target) {
                    lock (found) { found.Add(g); if (found.Count >= limit) return; }
                    break;
                }
                if (ply == n) break;
                int mv = m[ply], f = mv & 63, t = (mv >> 6) & 63, pc = board[f], dead = board[t];
                if (home[f] != 0 || home[t] != 0) break;
                if (dead == 0 && (pc & 7) == 1 && ((f ^ t) & 7) != 0) dead = 1 | (~pc & 8);     // en passant
                if (dead != 0) {
                    if (--have[dead & 8] < need[dead & 8]) break;
                    if ((dead & 7) == 1 && --have[dead] < need[dead]) break;
                }
                if (mv >> 12 != 0 && --have[pc] < need[pc]) break;
                Replayer.Step(board, mv, ref key, ref ep, ref rights, keep);
                if ((rights & rightsWanted) != rightsWanted) break;
            }
        }
    }
}

/// A file read through memory
unsafe class Mapped : IDisposable {
    readonly MemoryMappedFile file;
    readonly MemoryMappedViewAccessor view;
    public readonly byte* At;

    public Mapped(string path) {
        var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        file = MemoryMappedFile.CreateFromFile(stream, null, 0, MemoryMappedFileAccess.Read, null, HandleInheritability.None, false);
        view = file.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read);
        byte* p = null;
        view.SafeMemoryMappedViewHandle.AcquirePointer(ref p);
        At = p;
    }

    public void Dispose() {
        view.SafeMemoryMappedViewHandle.ReleasePointer();
        view.Dispose();
        file.Dispose();
    }
}

/// Replays the copied games and writes, for every position enough games reached, how they went on
/// and which games they were
unsafe class IndexBuilder {
    [StructLayout(LayoutKind.Sequential)]
    struct Row { public ulong Key; public uint Game, Move; }

    const int Buckets = 256, ChunkRows = 1024, SlabChunks = 4096;

    public long Positions, IndexedGames;
    public int Passes;

    readonly string outDir;
    readonly GameTable games;
    readonly long plies;
    readonly int threads;
    readonly long rowsPerPass;
    // Rows collect in small chunks, one open chunk per thread and bucket, cut from big slabs
    readonly List<IntPtr> slabs = new List<IntPtr>();
    int slabsUsed, chunkInSlab;

    public IndexBuilder(string outDir, GameTable games, long plies, int threads, int memoryMb) {
        this.outDir = outDir;
        this.games = games;
        this.plies = plies;
        this.threads = threads;
        rowsPerPass = Math.Max(2000, (long)memoryMb * 1000000 / sizeof(Row));
    }

    Row* NewChunk() {
        lock (slabs) {
            if (slabsUsed == 0 || chunkInSlab == SlabChunks) {
                if (slabsUsed == slabs.Count) slabs.Add(Marshal.AllocHGlobal(new IntPtr((long)SlabChunks * ChunkRows * sizeof(Row))));
                slabsUsed++;
                chunkInSlab = 0;
            }
            return (Row*)slabs[slabsUsed - 1] + (long)chunkInSlab++ * ChunkRows;
        }
    }

    class Bucket {
        public readonly List<IntPtr> Chunks = new List<IntPtr>();
        public int InLast = ChunkRows;
    }

    public void Run() {
        for (int g = 0; g < games.Count; g++) if (games.Cell[g] != GameTable.NoCell) IndexedGames++;
        Passes = (int)Math.Min(1024, Math.Max(1, (plies + games.Count + rowsPerPass - 1) / rowsPerPass));
        // Each thread replays its own run of games, so rows stay in game order
        var start = new int[threads + 1];
        var startPly = new long[threads + 1];
        long seen = 0;
        int next = 1;
        for (int g = 0; g < games.Count; g++) {
            while (next < threads && seen >= plies * next / threads) { start[next] = g; startPly[next++] = seen; }
            seen += games.Plies[g];
        }
        while (next <= threads) { start[next] = games.Count; startPly[next++] = seen; }

        var moves = MemoryMappedFile.CreateFromFile(Path.Combine(outDir, "moves.bin"), FileMode.Open, null, 0, MemoryMappedFileAccess.Read);
        var view = moves.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read);
        byte* basePtr = null;
        view.SafeMemoryMappedViewHandle.AcquirePointer(ref basePtr);
        try {
            using (var keys = Create("keys.bin")) using (var offsets = Create("offsets.bin")) using (var tree = Create("tree.bin")) {
                long at = 0;
                long steps = (long)Passes * games.Count, done = 0;
                for (int pass = 0; pass < Passes; pass++) {
                    uint lo = (uint)(65536L * pass / Passes), hi = (uint)(65536L * (pass + 1) / Passes);
                    slabsUsed = 0;
                    var buckets = new Bucket[threads][];
                    Program.Parallel(threads, delegate(int t) {
                        buckets[t] = new Bucket[Buckets];
                        for (int i = 0; i < Buckets; i++) buckets[t][i] = new Bucket();
                        Replay((ushort*)basePtr + startPly[t], start[t], start[t + 1], lo, hi, buckets[t],
                               delegate(int n) { Progress.Report("index", Interlocked.Add(ref done, n), steps); });
                    });
                    var parts = new Encoder[Buckets];
                    int nextBucket = -1;
                    Program.Parallel(threads, delegate {
                        var work = new Sorter();
                        int b;
                        while (!Program.Failed && (b = Interlocked.Increment(ref nextBucket)) < Buckets)
                            parts[b] = work.Build(buckets, b, games);
                    });
                    for (int b = 0; b < Buckets; b++) {
                        var part = parts[b];
                        if (part.Count == 0) continue;
                        Positions += part.Count;
                        keys.Write(part.Keys, 0, part.Count * 8);
                        fixed (byte* o = part.Offsets) for (int i = 0; i < part.Count; i++) ((long*)o)[i] += at;
                        offsets.Write(part.Offsets, 0, part.Count * 8);
                        tree.Write(part.Bytes, 0, part.Length);
                        at += part.Length;
                        parts[b] = null;
                    }
                }
                offsets.Write(BitConverter.GetBytes(at), 0, 8);   // where the last record ends
            }
        } finally {
            view.SafeMemoryMappedViewHandle.ReleasePointer();
            view.Dispose();
            moves.Dispose();
            foreach (var s in slabs) Marshal.FreeHGlobal(s);
            slabs.Clear();
        }
    }

    FileStream Create(string name) {
        return new FileStream(Path.Combine(outDir, name), FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20);
    }

    /// Plays the games from..to and keeps the positions whose key falls in this pass
    void Replay(ushort* m, int from, int to, uint lo, uint hi, Bucket[] buckets, Action<int> report) {
        byte* board = stackalloc byte[64];
        byte* first = stackalloc byte[64];
        ulong startKey = Replayer.Start(first);
        var open = new Row*[Buckets];
        uint width = hi - lo;
        int unreported = 0;
        fixed (byte* keep = Replayer.KeepRights)
        for (int g = from; g < to; g++) {
            int n = games.Plies[g];
            if (++unreported == 20000) { report(unreported); unreported = 0; if (Program.Failed) return; }
            if (games.Cell[g] == GameTable.NoCell) { m += n; continue; }
            for (int i = 0; i < 8; i++) ((ulong*)board)[i] = ((ulong*)first)[i];
            ulong key = startKey;       // without en passant, which only counts for one move
            ulong ep = 0;
            int rights = 15;
            for (int ply = 0; ; ply++) {
                ulong full = key ^ ep;
                uint top = (uint)(full >> 48);
                if (top >= lo && top < hi) {
                    int b = (int)((top - lo) * (long)Buckets / width);
                    var bucket = buckets[b];
                    if (bucket.InLast == ChunkRows) {
                        open[b] = NewChunk();
                        bucket.Chunks.Add((IntPtr)open[b]);
                        bucket.InLast = 0;
                    }
                    Row* r = open[b] + bucket.InLast++;
                    r->Key = full;
                    r->Game = (uint)g;
                    r->Move = ply < n ? m[ply] : 0u;
                }
                if (ply == n) break;
                Replayer.Step(board, m[ply], ref key, ref ep, ref rights, keep);
            }
            m += n;
        }
        report(unreported);
    }

    /// One bucket's finished records
    class Encoder {
        public byte[] Keys = new byte[1 << 12], Offsets = new byte[1 << 12], Bytes = new byte[1 << 14];
        public int Count, Length;

        public void Begin(ulong key) {
            if ((Count + 1) * 8 > Keys.Length) {
                Array.Resize(ref Keys, Keys.Length * 2);
                Array.Resize(ref Offsets, Offsets.Length * 2);
            }
            fixed (byte* k = Keys) ((ulong*)k)[Count] = key;
            fixed (byte* o = Offsets) ((long*)o)[Count] = Length;
            Count++;
        }

        public void Room(int bytes) {
            if (Length + bytes > Bytes.Length) Array.Resize(ref Bytes, Math.Max(Bytes.Length * 2, Length + bytes));
        }

        public void Varint(uint v) {
            while (v > 127) { Bytes[Length++] = (byte)(v | 128); v >>= 7; }
            Bytes[Length++] = (byte)v;
        }

        public void Short(int v) { Bytes[Length++] = (byte)v; Bytes[Length++] = (byte)(v >> 8); }
        public void Int(uint v) { Short((int)(v & 0xffff)); Short((int)(v >> 16)); }
    }

    /// One thread's working memory for sorting a bucket and adding up its positions
    class Sorter {
        const int Cells = 255, Groups = 15, MaxMoves = 256;
        Row[] a = new Row[1 << 16], b = new Row[1 << 16];
        readonly int[] counts = new int[2048];
        readonly int[] moveIds = new int[MaxMoves], moveGames = new int[MaxMoves], order = new int[MaxMoves];
        readonly int[][] cells = new int[MaxMoves][];
        readonly long[][] ratings = new long[MaxMoves][];
        readonly int[][] rated = new int[MaxMoves][];

        public Encoder Build(Bucket[][] all, int which, GameTable games) {
            int n = 0;
            foreach (var t in all) if (t[which].Chunks.Count > 0) n += (t[which].Chunks.Count - 1) * ChunkRows + t[which].InLast;
            var result = new Encoder();
            if (n < Program.MinGames) return result;
            if (a.Length < n) { a = new Row[n + n / 8]; b = new Row[a.Length]; }
            int at = 0;
            fixed (Row* to = a)
                foreach (var t in all) {
                    var chunks = t[which].Chunks;
                    for (int c = 0; c < chunks.Count; c++) {
                        Row* from = (Row*)chunks[c];
                        int rows = c == chunks.Count - 1 ? t[which].InLast : ChunkRows;
                        for (int i = 0; i < rows; i++) to[at++] = from[i];
                    }
                }
            Sort(n);
            fixed (Row* r = a)
                for (int i = 0; i < n; ) {
                    int j = i + 1;
                    ulong key = r[i].Key;
                    while (j < n && r[j].Key == key) j++;
                    if (j - i >= Program.MinGames) Add(result, r + i, j - i, games);
                    i = j;
                }
            // Don't hold on to the memory the start position's bucket needed
            if (a.Length > 1 << 22) { a = new Row[1 << 16]; b = new Row[1 << 16]; }
            return result;
        }

        /// By key, 11 bits at a time; equal keys keep their order, so each position's games stay sorted
        void Sort(int n) {
            for (int shift = 0; shift < 64; shift += 11) {
                Array.Clear(counts, 0, 2048);
                fixed (Row* from = a, to = b) fixed (int* c = counts) {
                    for (int i = 0; i < n; i++) c[(int)(from[i].Key >> shift) & 2047]++;
                    if (c[(int)(from[0].Key >> shift) & 2047] == n) continue;
                    int sum = 0;
                    for (int i = 0; i < 2048; i++) { int k = c[i]; c[i] = sum; sum += k; }
                    for (int i = 0; i < n; i++) to[c[(int)(from[i].Key >> shift) & 2047]++] = from[i];
                }
                var swap = a; a = b; b = swap;
            }
        }

        void Add(Encoder e, Row* r, int n, GameTable games) {
            // A game that came back to the position counts once, with its first move from there
            int unique = 0;
            for (int i = 0; i < n; i++) if (unique == 0 || r[i].Game != r[unique - 1].Game) r[unique++] = r[i];
            n = unique;
            if (n < Program.MinGames) return;
            int moves = 0;
            for (int i = 0; i < n; i++) {
                int mv = (int)r[i].Move, k = 0;
                while (k < moves && moveIds[k] != mv) k++;
                if (k == moves) {
                    if (moves == MaxMoves) throw new InvalidDataException("Too many moves in one position");
                    moveIds[moves] = mv;
                    moveGames[moves++] = 0;
                    if (cells[k] == null) { cells[k] = new int[Cells]; ratings[k] = new long[Groups]; rated[k] = new int[Groups]; }
                }
                int cell = games.Cell[r[i].Game];
                moveGames[k]++;
                cells[k][cell]++;
                if (cell >= 51) {
                    int group = Group(cell);
                    ratings[k][group] += games.RatingSum[r[i].Game];
                    rated[k][group]++;
                }
            }
            // Most played first; games that ended here (move 0) last
            for (int i = 0; i < moves; i++) {
                int j = i;
                while (j > 0 && Before(i, order[j - 1])) { order[j] = order[j - 1]; j--; }
                order[j] = i;
            }
            e.Begin(r[0].Key);
            e.Room(16);
            e.Varint((uint)n);
            e.Varint((uint)moves);
            for (int o = 0; o < moves; o++) {
                int k = order[o], used = 0;
                var c = cells[k];
                for (int i = 0; i < Cells; i++) if (c[i] != 0) used++;
                e.Room(8 + used * 6 + Groups * 2);
                e.Short(moveIds[k]);
                e.Varint((uint)used);
                for (int i = 0; i < Cells; i++) if (c[i] != 0) { e.Bytes[e.Length++] = (byte)i; e.Varint((uint)c[i]); c[i] = 0; }
                for (int g = 0; g < Groups; g++) if (rated[k][g] != 0) {
                    e.Short((int)((ratings[k][g] + rated[k][g]) / (2 * rated[k][g])));
                    ratings[k][g] = rated[k][g] = 0;
                }
            }
            if (n >= Program.TopFrom) Top(e, r, n, games);
            e.Room(n * 5);
            uint last = 0;
            for (int i = 0; i < n; i++) { e.Varint(r[i].Game - last); last = r[i].Game; }
        }

        bool Before(int x, int y) {
            if (moveIds[x] == 0 || moveIds[y] == 0) return moveIds[y] == 0;
            return moveGames[x] > moveGames[y];
        }

        /// Rating band x era (to 2009, 2010s, from 2020): one average rating is kept for each
        static int Group(int cell) {
            int period = cell / 3 % 17;
            return cell / 51 * 3 + (period >= 15 ? 2 : period >= 13 ? 1 : 0);
        }

        /// The highest-rated dated games of all time, since 2010 and since 2020
        void Top(Encoder e, Row* r, int n, GameTable games) {
            e.Room(3 * (2 + 4 * Program.TopCount));
            for (int era = 0; era < 3; era++) {
                var best = new List<uint>(Program.TopCount + 1);
                for (int i = 0; i < n; i++) {
                    uint g = r[i].Game;
                    int cell = games.Cell[g], sum = games.RatingSum[g];
                    if (sum == 0 || cell / 3 % 17 == 0 || Group(cell) % 3 < era) continue;
                    if (best.Count == Program.TopCount && sum <= games.RatingSum[best[best.Count - 1]]) continue;
                    int at = best.Count;
                    while (at > 0 && games.RatingSum[best[at - 1]] < sum) at--;
                    best.Insert(at, g);
                    if (best.Count > Program.TopCount) best.RemoveAt(best.Count - 1);
                }
                e.Varint((uint)best.Count);
                foreach (uint g in best) e.Int(g);
            }
        }
    }
}
