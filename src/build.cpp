// build.cpp -- turn Wikimedia SQL dumps into the speedrun link graph.

#include "common.hpp"
#include "commands.hpp"

#include <omp.h>

namespace wtb {
namespace {

struct PageRec {
    uint32_t page_id;
    uint32_t title_off;
    uint32_t title_len;
    uint8_t is_redirect;
};

struct PageStore {
    std::vector<PageRec> pages;
    std::vector<char> blob;
    uint32_t max_page_id = 0;

    std::string_view title(uint32_t rec) const {
        const PageRec& p = pages[rec];
        return std::string_view(blob.data() + p.title_off, p.title_len);
    }
};

uint64_t title_hash(std::string_view s) {
    uint64_t h = 1469598103934665603ULL;
    for (unsigned char c : s) {
        h ^= c;
        h *= 1099511628211ULL;
    }
    h ^= h >> 33;
    h *= 0xff51afd7ed558ccdULL;
    h ^= h >> 33;
    return h | 1;
}

struct TitleMap {
    std::vector<uint64_t> hashes;
    std::vector<uint32_t> recs;
    size_t mask = 0;
    const PageStore* ps = nullptr;

    void build(const PageStore& store) {
        ps = &store;
        size_t want = store.pages.size() + store.pages.size() / 2 + 16;
        size_t sz = 1;
        while (sz < want) sz <<= 1;
        hashes.assign(sz, 0);
        recs.assign(sz, NONE);
        mask = sz - 1;
        for (uint32_t i = 0; i < store.pages.size(); ++i) {
            std::string_view t = store.title(i);
            uint64_t h = title_hash(t);
            size_t j = (size_t)h & mask;
            while (hashes[j]) {
                if (hashes[j] == h && ps->title(recs[j]) == t) break;
                j = (j + 1) & mask;
            }
            if (!hashes[j]) {
                hashes[j] = h;
                recs[j] = i;
            }
        }
    }

    uint32_t find(std::string_view title) const {
        thread_local std::string norm;
        norm.assign(title.data(), title.size());
        normalize_title(norm);
        uint64_t h = title_hash(norm);
        size_t j = (size_t)h & mask;
        while (hashes[j]) {
            if (hashes[j] == h && ps->title(recs[j]) == norm) return recs[j];
            j = (j + 1) & mask;
        }
        return NONE;
    }
};

void load_pages(const std::string& path, PageStore& ps) {
    GzLineReader r(path);
    std::string_view line;
    uint64_t rows = 0, kept = 0;
    while (r.next(line)) {
        if (line.size() < 2 || line[0] != '(') continue;
        Field f[4];
        int nf = parse_fields(line, f, 4);
        if (nf < 4) continue;
        ++rows;
        int64_t ns = field_i64(f[1]);
        if (ns != 0) continue;
        int64_t id = field_i64(f[0]);
        if (id <= 0 || id > 0x7fffffffLL) continue;
        std::string title = unescape(std::string_view(f[2].p, f[2].len));
        if (title.empty()) continue;
        // MediaWiki stores namespace-0 titles with underscores; the rest of
        // the pipeline (and humans) use spaces.  Normalize once here.
        normalize_title(title);
        PageRec rec;
        rec.page_id = (uint32_t)id;
        rec.title_off = (uint32_t)ps.blob.size();
        rec.title_len = (uint32_t)title.size();
        rec.is_redirect = field_i64(f[3]) != 0;
        ps.blob.insert(ps.blob.end(), title.begin(), title.end());
        ps.pages.push_back(rec);
        if (rec.page_id > ps.max_page_id) ps.max_page_id = rec.page_id;
        ++kept;
    }
    std::fprintf(stderr, "page: %llu rows, %llu namespace-0 pages\n",
                 (unsigned long long)rows, (unsigned long long)kept);
}

void load_redirects(const std::string& path, const PageStore& ps, const TitleMap& tm,
                    std::vector<uint32_t>& redir) {
    redir.assign((size_t)ps.max_page_id + 1, 0);
    GzLineReader r(path);
    std::string_view line;
    uint64_t rows = 0, kept = 0;
    while (r.next(line)) {
        if (line.size() < 2 || line[0] != '(') continue;
        Field f[4];
        int nf = parse_fields(line, f, 4);
        if (nf < 3) continue;
        ++rows;
        int64_t ns = field_i64(f[1]);
        if (ns != 0) continue;
        if (nf >= 4 && !f[3].null && f[3].len != 0) continue;  // interwiki redirect
        int64_t from = field_i64(f[0]);
        if (from <= 0 || from > (int64_t)ps.max_page_id) continue;
        std::string title = unescape(std::string_view(f[2].p, f[2].len));
        uint32_t rec = tm.find(title);
        if (rec == NONE) continue;
        redir[(uint32_t)from] = ps.pages[rec].page_id;
        ++kept;
    }
    std::fprintf(stderr, "redirect: %llu rows, %llu resolved to namespace-0 pages\n",
                 (unsigned long long)rows, (unsigned long long)kept);
}

struct Resolver {
    const PageStore& ps;
    const std::vector<uint32_t>& pageid_to_idx;
    const std::vector<uint32_t>& redir;
    std::vector<uint32_t> resolved;

    Resolver(const PageStore& p, const std::vector<uint32_t>& p2i,
             const std::vector<uint32_t>& rd)
        : ps(p), pageid_to_idx(p2i), redir(rd) {
        resolved.assign((size_t)p.max_page_id + 1, NONE);
    }

    uint32_t resolve(uint32_t pid) {
        if (pid == 0 || pid > ps.max_page_id) return NONE;
        if (resolved[pid] != NONE) return resolved[pid];
        constexpr uint32_t VISITING = NONE - 1;
        uint32_t cur = pid;
        std::vector<uint32_t> path;
        uint32_t result = NONE;
        while (cur != 0 && cur <= ps.max_page_id) {
            uint32_t idx = pageid_to_idx[cur];
            if (idx != NONE) {
                result = idx;
                break;
            }
            if (resolved[cur] != NONE) {
                result = resolved[cur] == VISITING ? NONE : resolved[cur];
                break;
            }
            uint32_t nxt = redir[cur];
            if (nxt == 0 || nxt == cur) break;
            resolved[cur] = VISITING;
            path.push_back(cur);
            cur = nxt;
        }
        for (uint32_t p : path) resolved[p] = result;
        resolved[pid] = result;
        return result;
    }
};

void load_linktargets(const std::string& path, const PageStore& ps, const TitleMap& tm,
                      Resolver& resolver, std::vector<uint32_t>& lt_to_idx) {
    uint32_t max_lt = 0;
    uint64_t rows = 0, ns0 = 0;
    {
        GzLineReader r(path);
        std::string_view line;
        while (r.next(line)) {
            if (line.size() < 2 || line[0] != '(') continue;
            Field f[4];
            int nf = parse_fields(line, f, 4);
            if (nf < 2) continue;
            ++rows;
            if (field_i64(f[1]) != 0) continue;
            ++ns0;
            int64_t id = field_i64(f[0]);
            if (id > 0 && id <= 0x7fffffffLL && (uint32_t)id > max_lt) max_lt = (uint32_t)id;
        }
    }
    std::fprintf(stderr, "linktarget: %llu rows, %llu namespace-0 targets, max id %u\n",
                 (unsigned long long)rows, (unsigned long long)ns0, max_lt);
    lt_to_idx.assign((size_t)max_lt + 1, NONE);

    GzLineReader r(path);
    std::string_view line;
    uint64_t kept = 0;
    while (r.next(line)) {
        if (line.size() < 2 || line[0] != '(') continue;
        Field f[4];
        int nf = parse_fields(line, f, 4);
        if (nf < 3) continue;
        if (field_i64(f[1]) != 0) continue;
        int64_t id = field_i64(f[0]);
        if (id <= 0 || id > (int64_t)max_lt) continue;
        std::string title = unescape(std::string_view(f[2].p, f[2].len));
        uint32_t rec = tm.find(title);
        if (rec == NONE) continue;
        uint32_t idx = resolver.resolve(ps.pages[rec].page_id);
        if (idx != NONE) {
            lt_to_idx[(uint32_t)id] = idx;
            ++kept;
        }
    }
    std::fprintf(stderr, "linktarget: %llu targets resolved to articles\n",
                 (unsigned long long)kept);
}

void write_titles(const std::string& dir, const std::vector<uint32_t>& arts,
                  const PageStore& ps) {
    uint32_t n = (uint32_t)arts.size();
    std::vector<uint64_t> offs((size_t)n + 1);
    std::vector<char> blob;
    blob.reserve(ps.blob.size());
    for (uint32_t i = 0; i < n; ++i) {
        offs[i] = blob.size();
        std::string_view t = ps.title(arts[i]);
        blob.insert(blob.end(), t.begin(), t.end());
    }
    offs[n] = blob.size();

    std::FILE* f = create_file(dir + "/titles.bin");
    TitlesHeader h;
    std::memcpy(h.magic, "WTT1", 4);
    h.n = n;
    write_pod(f, h);
    write_checked(f, offs.data(), offs.size() * sizeof(uint64_t), dir + "/titles.bin");
    write_checked(f, blob.data(), blob.size(), dir + "/titles.bin");
    close_checked(f, dir + "/titles.bin");
    std::fprintf(stderr, "titles: %u articles, %.1f MB\n", n, blob.size() / 1e6);
}

void write_pageids(const std::string& dir, const std::vector<uint32_t>& arts,
                   const PageStore& ps) {
    uint32_t n = (uint32_t)arts.size();
    std::vector<uint32_t> ids(n);
    for (uint32_t i = 0; i < n; ++i) ids[i] = ps.pages[arts[i]].page_id;
    std::FILE* f = create_file(dir + "/pageids.bin");
    PageIdsHeader h;
    std::memcpy(h.magic, "WTP1", 4);
    h.n = n;
    write_pod(f, h);
    write_checked(f, ids.data(), (size_t)n * 4, dir + "/pageids.bin");
    close_checked(f, dir + "/pageids.bin");
}

void write_all_titles(const std::string& dir, const PageStore& ps, Resolver& resolver) {
    uint32_t n = (uint32_t)ps.pages.size();
    std::vector<uint32_t> order(n);
    for (uint32_t i = 0; i < n; ++i) order[i] = i;
    std::sort(order.begin(), order.end(),
              [&](uint32_t a, uint32_t b) { return ps.title(a) < ps.title(b); });

    std::vector<uint64_t> offs((size_t)n + 1);
    std::vector<uint32_t> idx(n);
    std::vector<char> blob;
    blob.reserve(ps.blob.size());
    for (uint32_t i = 0; i < n; ++i) {
        uint32_t rec = order[i];
        offs[i] = blob.size();
        std::string_view t = ps.title(rec);
        blob.insert(blob.end(), t.begin(), t.end());
        idx[i] = resolver.resolve(ps.pages[rec].page_id);
    }
    offs[n] = blob.size();

    std::FILE* f = create_file(dir + "/all_titles.bin");
    AllTitlesHeader h;
    std::memcpy(h.magic, "WTA1", 4);
    h.n = n;
    write_pod(f, h);
    write_checked(f, offs.data(), offs.size() * sizeof(uint64_t), dir + "/all_titles.bin");
    write_checked(f, idx.data(), idx.size() * 4, dir + "/all_titles.bin");
    write_checked(f, blob.data(), blob.size(), dir + "/all_titles.bin");
    close_checked(f, dir + "/all_titles.bin");
    std::fprintf(stderr, "all_titles: %u namespace-0 titles, %.1f MB\n", n, blob.size() / 1e6);
}

struct EdgeStats {
    uint64_t raw = 0;
    uint64_t kept = 0;
    uint64_t skip_ns = 0;
    uint64_t skip_from = 0;
    uint64_t skip_to = 0;
    uint64_t self = 0;
};

void build_edges(const std::string& path, const std::vector<uint32_t>& pageid_to_idx,
                 const std::vector<uint32_t>& lt_to_idx, const std::string& out_path,
                 EdgeStats& st) {
    std::FILE* f = create_file(out_path);
    std::vector<uint32_t> buf;
    buf.reserve(1u << 20);
    GzLineReader r(path);
    std::string_view line;
    while (r.next(line)) {
        if (line.size() < 2 || line[0] != '(') continue;
        Field fld[4];
        int nf = parse_fields(line, fld, 4);
        if (nf < 3) continue;
        int64_t ns = field_i64(fld[1]);
        if (ns != 0) {
            ++st.skip_ns;
            continue;
        }
        ++st.raw;
        int64_t from = field_i64(fld[0]);
        int64_t tid = field_i64(fld[2]);
        if (from <= 0 || (uint64_t)from >= pageid_to_idx.size() ||
            pageid_to_idx[(uint32_t)from] == NONE) {
            ++st.skip_from;
            continue;
        }
        if (tid < 0 || (uint64_t)tid >= lt_to_idx.size() || lt_to_idx[(uint32_t)tid] == NONE) {
            ++st.skip_to;
            continue;
        }
        uint32_t u = pageid_to_idx[(uint32_t)from];
        uint32_t v = lt_to_idx[(uint32_t)tid];
        if (u == v) {
            ++st.self;
            continue;
        }
        buf.push_back(u);
        buf.push_back(v);
        ++st.kept;
        if (buf.size() >= (1u << 20)) {
            if (std::fwrite(buf.data(), 4, buf.size(), f) != buf.size()) die("edge write failed");
            buf.clear();
        }
    }
    if (!buf.empty()) {
        if (std::fwrite(buf.data(), 4, buf.size(), f) != buf.size()) die("edge write failed");
    }
    close_checked(f, out_path);
    std::fprintf(stderr,
                 "pagelinks: raw %llu, kept %llu (skip ns %llu, source %llu, target %llu, "
                 "self %llu)\n",
                 (unsigned long long)st.raw, (unsigned long long)st.kept,
                 (unsigned long long)st.skip_ns, (unsigned long long)st.skip_from,
                 (unsigned long long)st.skip_to, (unsigned long long)st.self);
}

struct CsrStats {
    uint64_t edges = 0;
    uint32_t max_out = 0;
    uint32_t max_in = 0;
    uint32_t max_out_node = 0;
    uint32_t max_in_node = 0;
    uint64_t isolated = 0;
    uint64_t no_in = 0;
    uint64_t no_out = 0;
};

void build_csr(const std::string& edge_path, const std::string& out_dir, uint32_t n,
               uint64_t m, int threads, CsrStats& st) {
    Mmap em;
    em.open(edge_path);
    check(em.size() == (size_t)m * 8, "edge file size mismatch");
    const uint32_t* pairs = (const uint32_t*)em.data();

    std::fprintf(stderr, "csr: counting %llu raw edges\n", (unsigned long long)m);
    std::vector<uint32_t> deg(n, 0);
    for (uint64_t i = 0; i < m; ++i) {
        uint32_t u = pairs[2 * i];
        uint32_t v = pairs[2 * i + 1];
        if (u >= n || v >= n) die("edge endpoint out of range");
        ++deg[u];
    }
    std::vector<uint32_t> off((size_t)n + 1);
    for (uint32_t i = 0; i < n; ++i) off[i + 1] = off[i] + deg[i];

    std::vector<uint32_t> fwd(m);
    std::vector<uint32_t> pos(off.begin(), off.end() - 1);
    for (uint64_t i = 0; i < m; ++i) {
        uint32_t u = pairs[2 * i];
        uint32_t v = pairs[2 * i + 1];
        fwd[pos[u]++] = v;
    }
    pos.clear();
    pos.shrink_to_fit();
    em.close();

    std::fprintf(stderr, "csr: deduplicating adjacency (threads=%d)\n", threads);
    std::vector<uint32_t> new_deg(n);
#pragma omp parallel for schedule(dynamic, 2048) num_threads(threads)
    for (int64_t uu = 0; uu < (int64_t)n; ++uu) {
        uint32_t u = (uint32_t)uu;
        auto b = fwd.begin() + off[u];
        auto e = fwd.begin() + off[u + 1];
        std::sort(b, e);
        auto it = std::unique(b, e);
        new_deg[u] = (uint32_t)(it - b);
    }
    std::vector<uint32_t> noff((size_t)n + 1);
    for (uint32_t i = 0; i < n; ++i) noff[i + 1] = noff[i] + new_deg[i];
    for (uint32_t u = 0; u < n; ++u) {
        uint32_t d = new_deg[u];
        if (d) std::memmove(&fwd[noff[u]], &fwd[off[u]], (size_t)d * 4);
    }
    uint64_t new_m = noff[n];
    std::fprintf(stderr, "csr: %llu edges after dedup (%.1f%% of raw)\n",
                 (unsigned long long)new_m,
                 m ? 100.0 * (double)new_m / (double)m : 0.0);

    {
        std::FILE* f = create_file(out_dir + "/forward.bin");
        GraphHeader h;
        std::memcpy(h.magic, "WTF1", 4);
        h.n = n;
        h.m = new_m;
        write_pod(f, h);
        write_checked(f, noff.data(), noff.size() * 4, out_dir + "/forward.bin");
        write_checked(f, fwd.data(), (size_t)new_m * 4, out_dir + "/forward.bin");
        close_checked(f, out_dir + "/forward.bin");
    }

    std::fprintf(stderr, "csr: building reverse graph\n");
    std::vector<uint32_t> rdeg(n, 0);
    for (uint32_t u = 0; u < n; ++u) {
        for (uint32_t i = noff[u]; i < noff[u + 1]; ++i) ++rdeg[fwd[i]];
    }
    std::vector<uint32_t> roff((size_t)n + 1);
    for (uint32_t i = 0; i < n; ++i) roff[i + 1] = roff[i] + rdeg[i];
    std::vector<uint32_t> redge(new_m);
    std::vector<uint32_t> rpos(roff.begin(), roff.end() - 1);
    for (uint32_t u = 0; u < n; ++u) {
        for (uint32_t i = noff[u]; i < noff[u + 1]; ++i) {
            uint32_t v = fwd[i];
            redge[rpos[v]++] = u;
        }
    }
    {
        std::FILE* f = create_file(out_dir + "/reverse.bin");
        GraphHeader h;
        std::memcpy(h.magic, "WTR1", 4);
        h.n = n;
        h.m = new_m;
        write_pod(f, h);
        write_checked(f, roff.data(), roff.size() * 4, out_dir + "/reverse.bin");
        write_checked(f, redge.data(), (size_t)new_m * 4, out_dir + "/reverse.bin");
        close_checked(f, out_dir + "/reverse.bin");
    }

    st.edges = new_m;
    for (uint32_t u = 0; u < n; ++u) {
        uint32_t od = noff[u + 1] - noff[u];
        uint32_t id = roff[u + 1] - roff[u];
        if (od > st.max_out) {
            st.max_out = od;
            st.max_out_node = u;
        }
        if (id > st.max_in) {
            st.max_in = id;
            st.max_in_node = u;
        }
        if (od == 0 && id == 0) ++st.isolated;
        if (id == 0) ++st.no_in;
        if (od == 0) ++st.no_out;
    }
}

void write_meta(const std::string& dir, size_t namespace0_pages, uint32_t n, const CsrStats& st,
                const EdgeStats& es, const std::string& dump_date) {
    std::FILE* f = create_file(dir + "/meta.txt");
    std::fprintf(f, "wikipedia_speedrun_tablebase graph\n");
    std::fprintf(f, "dump_date %s\n", dump_date.c_str());
    std::fprintf(f, "articles %u\n", n);
    std::fprintf(f, "edges %llu\n", (unsigned long long)st.edges);
    std::fprintf(f, "namespace0_pages %zu\n", namespace0_pages);
    std::fprintf(f, "raw_pagelinks_rows %llu\n", (unsigned long long)es.raw);
    std::fprintf(f, "max_out_degree %u\n", st.max_out);
    std::fprintf(f, "max_in_degree %u\n", st.max_in);
    std::fprintf(f, "articles_with_no_inlinks %llu\n", (unsigned long long)st.no_in);
    std::fprintf(f, "articles_with_no_outlinks %llu\n", (unsigned long long)st.no_out);
    std::fprintf(f, "isolated_articles %llu\n", (unsigned long long)st.isolated);
    close_checked(f, dir + "/meta.txt");
}

void print_top_inlinks(const std::string& graph_dir, const CsrStats& st) {
    Titles titles;
    titles.open(graph_dir + "/titles.bin");
    Graph g;
    g.open(graph_dir);
    std::vector<std::pair<uint32_t, uint32_t>> top;
    for (uint32_t u = 0; u < g.n; ++u) {
        uint32_t d = g.in_degree(u);
        if (top.size() < 25) {
            top.push_back({d, u});
            if (top.size() == 25)
                std::make_heap(top.begin(), top.end(), std::greater<>());
        } else if (d > top.front().first) {
            std::pop_heap(top.begin(), top.end(), std::greater<>());
            top.back() = {d, u};
            std::push_heap(top.begin(), top.end(), std::greater<>());
        }
    }
    std::sort(top.begin(), top.end(), [](auto& a, auto& b) { return a.first > b.first; });
    std::fprintf(stderr, "top inlinks:\n");
    for (auto& [d, u] : top)
        std::fprintf(stderr, "  %8u  %.*s\n", d, (int)titles.get(u).size(), titles.get(u).data());
}

}  // namespace

int cmd_build(int argc, char** argv) {
    std::string dumps = "dumps";
    std::string graph = "graph";
    int threads = (int)std::thread::hardware_concurrency();
    std::string dump_date = "unknown";
    std::string prefix = "enwiki";
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--dumps" && i + 1 < argc) dumps = argv[++i];
        else if (a == "--out" && i + 1 < argc) graph = argv[++i];
        else if (a == "--threads" && i + 1 < argc) threads = parse_int_arg("--threads", argv[++i]);
        else if (a == "--date" && i + 1 < argc) dump_date = argv[++i];
        else if (a == "--prefix" && i + 1 < argc) prefix = argv[++i];
        else die("unknown build option: " + a);
    }
    if (threads < 1) threads = 1;
    omp_set_num_threads(threads);
    ::mkdir(graph.c_str(), 0755);

    auto find_dump = [&](const std::string& table) {
        std::vector<std::string> candidates;
        if (dump_date.size() == 8)
            candidates.push_back(dumps + "/" + prefix + "-" + dump_date + "-" + table + ".sql.gz");
        candidates.push_back(dumps + "/" + prefix + "-latest-" + table + ".sql.gz");
        for (const auto& path : candidates) {
            std::FILE* f = std::fopen(path.c_str(), "rb");
            if (f) {
                std::fclose(f);
                return path;
            }
        }
        die("missing dump file for " + table + " (looked for " + candidates.front() + ")");
        return std::string{};
    };
    std::string page_path = find_dump("page");
    std::string redirect_path = find_dump("redirect");
    std::string linktarget_path = find_dump("linktarget");
    std::string pagelinks_path = find_dump("pagelinks");

    uint64_t t0 = now_ms();
    PageStore ps;
    load_pages(page_path, ps);
    const size_t namespace0_pages = ps.pages.size();

    TitleMap tm;
    std::fprintf(stderr, "building title index over %zu pages\n", ps.pages.size());
    tm.build(ps);

    std::vector<uint32_t> redir;
    load_redirects(redirect_path, ps, tm, redir);
    // A page with a redirect row is a redirect even if page_is_redirect was
    // stale; clicking a link to it lands on the target.
    uint64_t marked = 0;
    for (PageRec& p : ps.pages) {
        if (!p.is_redirect && p.page_id < redir.size() && redir[p.page_id] != 0) {
            p.is_redirect = 1;
            ++marked;
        }
    }
    if (marked) std::fprintf(stderr, "marked %llu extra redirects\n", (unsigned long long)marked);

    std::vector<uint32_t> arts;
    arts.reserve(ps.pages.size());
    for (uint32_t i = 0; i < ps.pages.size(); ++i)
        if (!ps.pages[i].is_redirect) arts.push_back(i);
    std::fprintf(stderr, "sorting %zu articles by title\n", arts.size());
    std::sort(arts.begin(), arts.end(),
              [&](uint32_t a, uint32_t b) { return ps.title(a) < ps.title(b); });
    uint32_t n = (uint32_t)arts.size();
    if (n == 0) die("no articles found");

    std::vector<uint32_t> pageid_to_idx((size_t)ps.max_page_id + 1, NONE);
    for (uint32_t i = 0; i < n; ++i) pageid_to_idx[ps.pages[arts[i]].page_id] = i;

    write_titles(graph, arts, ps);
    write_pageids(graph, arts, ps);

    Resolver resolver(ps, pageid_to_idx, redir);
    std::fprintf(stderr, "resolving redirects\n");
    for (uint32_t i = 0; i < ps.pages.size(); ++i) resolver.resolve(ps.pages[i].page_id);
    write_all_titles(graph, ps, resolver);

    std::vector<uint32_t> lt_to_idx;
    load_linktargets(linktarget_path, ps, tm, resolver, lt_to_idx);
    redir.clear();
    redir.shrink_to_fit();
    resolver.resolved.clear();
    resolver.resolved.shrink_to_fit();

    // Release the large title structures before building edges.
    tm = TitleMap{};
    ps.pages.clear();
    ps.pages.shrink_to_fit();
    ps.blob.clear();
    ps.blob.shrink_to_fit();

    EdgeStats es;
    std::string edge_path = graph + "/edges.tmp";
    std::fprintf(stderr, "building edge list\n");
    build_edges(pagelinks_path, pageid_to_idx, lt_to_idx, edge_path, es);
    uint64_t m = es.kept;
    pageid_to_idx.clear();
    pageid_to_idx.shrink_to_fit();
    lt_to_idx.clear();
    lt_to_idx.shrink_to_fit();

    CsrStats cs;
    build_csr(edge_path, graph, n, m, threads, cs);
    std::remove(edge_path.c_str());

    write_meta(graph, namespace0_pages, n, cs, es, dump_date);
    print_top_inlinks(graph, cs);
    std::fprintf(stderr, "build done in %.1f s: %u articles, %llu edges\n", (now_ms() - t0) / 1000.0,
                 n, (unsigned long long)cs.edges);
    return 0;
}

}  // namespace wtb
