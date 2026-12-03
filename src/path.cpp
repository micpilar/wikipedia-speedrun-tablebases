// path.cpp -- exact shortest path between two articles without a tablebase.
//
// A reverse BFS from one ending produces distances for every article at once,
// which is what the precomputed tablebases need.  For a single pair that is
// wasteful: a bidirectional BFS from both endpoints usually meets after a few
// thousand nodes.  This command implements that one-off search.

#include "common.hpp"
#include "commands.hpp"

#include <algorithm>
#include <climits>
#include <cstdio>
#include <string>
#include <vector>

namespace wtb {
namespace {

uint32_t resolve_title(std::string_view name, const Titles& titles, const AllTitles& all) {
    std::string s = trim(name);
    if (s.empty()) return NONE;
    uint32_t idx = all.find(s);
    if (idx != NONE) return idx;
    std::string n = s;
    normalize_title(n);
    idx = all.find(n);
    if (idx != NONE) return idx;
    idx = titles.find(s);
    if (idx != NONE) return idx;
    return titles.find(n);
}

struct Search {
    const Graph& g;
    std::vector<uint8_t> df, db;
    std::vector<int32_t> pf, pb;
    std::vector<uint32_t> ff, fb, nf, nb;
    uint32_t visited_f = 0, visited_b = 0;
    int distance = INT_MAX;
    uint32_t meet = NONE;

    explicit Search(const Graph& graph)
        : g(graph), df(graph.n, UNREACHABLE), db(graph.n, UNREACHABLE),
          pf(graph.n, -1), pb(graph.n, -1) {}

    void run(uint32_t start, uint32_t end) {
        if (start == end) {
            distance = 0;
            meet = start;
            return;
        }
        df[start] = 0;
        pf[start] = -1;
        db[end] = 0;
        pb[end] = -1;
        ff.push_back(start);
        fb.push_back(end);
        visited_f = visited_b = 1;
        int depf = 0, depb = 0;

        // Each side is expanded one full layer at a time.  The first node
        // reached by both searches proves the shortest distance: any shorter
        // path would have a node that both sides already visited.
        while (!ff.empty() && !fb.empty()) {
            bool forward = ff.size() <= fb.size();
            if (forward) {
                if (depf + 1 >= UNREACHABLE) break;
                nf.clear();
                for (uint32_t u : ff) {
                    for (uint32_t i = g.foff[u]; i < g.foff[u + 1]; ++i) {
                        uint32_t v = g.fedge[i];
                        if (df[v] != UNREACHABLE) continue;
                        df[v] = (uint8_t)(depf + 1);
                        pf[v] = (int32_t)u;
                        nf.push_back(v);
                        ++visited_f;
                        if (db[v] != UNREACHABLE) {
                            distance = (int)df[v] + (int)db[v];
                            meet = v;
                            goto done;
                        }
                    }
                }
                ff.swap(nf);
                ++depf;
            } else {
                if (depb + 1 >= UNREACHABLE) break;
                nb.clear();
                for (uint32_t u : fb) {
                    for (uint32_t i = g.roff[u]; i < g.roff[u + 1]; ++i) {
                        uint32_t v = g.redge[i];
                        if (db[v] != UNREACHABLE) continue;
                        db[v] = (uint8_t)(depb + 1);
                        pb[v] = (int32_t)u;
                        nb.push_back(v);
                        ++visited_b;
                        if (df[v] != UNREACHABLE) {
                            distance = (int)df[v] + (int)db[v];
                            meet = v;
                            goto done;
                        }
                    }
                }
                fb.swap(nb);
                ++depb;
            }
        }
    done:;
    }

    std::vector<uint32_t> path() const {
        std::vector<uint32_t> out;
        if (distance == INT_MAX) return out;
        for (uint32_t u = meet; u != NONE; u = (uint32_t)pf[u]) out.push_back(u);
        std::reverse(out.begin(), out.end());
        for (uint32_t u = (uint32_t)pb[meet]; u != NONE; u = (uint32_t)pb[u]) out.push_back(u);
        return out;
    }
};

}  // namespace

int cmd_path(int argc, char** argv) {
    std::string graph_dir = "graph";
    std::string start_name, end_name;
    bool tsv = false;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--graph" && i + 1 < argc) graph_dir = argv[++i];
        else if (a == "--start" && i + 1 < argc) start_name = argv[++i];
        else if (a == "--end" && i + 1 < argc) end_name = argv[++i];
        else if (a == "--tsv") tsv = true;
        else die("unknown path option: " + a);
    }
    if (start_name.empty()) die("path requires --start TITLE");
    if (end_name.empty()) die("path requires --end TITLE");

    Graph g;
    g.open(graph_dir);
    Titles titles;
    titles.open(graph_dir + "/titles.bin");
    AllTitles all;
    all.open(graph_dir + "/all_titles.bin");
    check(titles.n == g.n, "graph/titles size mismatch");

    uint32_t start = resolve_title(start_name, titles, all);
    if (start == NONE) die("cannot resolve start title: " + start_name);
    uint32_t end = resolve_title(end_name, titles, all);
    if (end == NONE) die("cannot resolve ending title: " + end_name);

    uint64_t t0 = now_ms();
    Search s(g);
    s.run(start, end);
    uint64_t elapsed = now_ms() - t0;
    std::vector<uint32_t> path = s.path();

    if (s.distance == INT_MAX) {
        std::printf("no path from %.*s to %.*s\n", (int)titles.get(start).size(),
                    titles.get(start).data(), (int)titles.get(end).size(), titles.get(end).data());
        std::fprintf(stderr, "bidirectional BFS: %u forward + %u backward nodes, %llu ms\n",
                     s.visited_f, s.visited_b, (unsigned long long)elapsed);
        return 0;
    }
    if (tsv) {
        std::printf("%d", s.distance);
        for (uint32_t u : path)
            std::printf("\t%.*s", (int)titles.get(u).size(), titles.get(u).data());
        std::printf("\n");
    } else {
        std::printf("path from %.*s to %.*s: %d clicks\n", (int)titles.get(start).size(),
                    titles.get(start).data(), (int)titles.get(end).size(), titles.get(end).data(),
                    s.distance);
        for (size_t i = 0; i < path.size(); ++i)
            std::printf("%3zu  %.*s\n", i, (int)titles.get(path[i]).size(),
                        titles.get(path[i]).data());
    }
    std::fprintf(stderr, "bidirectional BFS: %u forward + %u backward nodes, %llu ms\n",
                 s.visited_f, s.visited_b, (unsigned long long)elapsed);
    return 0;
}

}  // namespace wtb
