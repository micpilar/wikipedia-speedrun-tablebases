#include "commands.hpp"

#include <cstdio>
#include <cstring>
#include <string>

static void usage() {
    std::fprintf(stderr,
                 "wtb -- Wikipedia speedrun tablebase tools\n"
                 "\n"
                 "  wtb build --dumps DIR --out graph/ [--threads N] [--date YYYYMMDD]\n"
                 "            [--prefix enwiki]\n"
                 "  wtb gen   --graph graph/ --endings FILE --out endings/ [--threads N]\n"
                 "            [--date YYYYMMDD] [--limit N] [--start N] [--level 1-19]\n"
                 "            [--force] [--dry-run]\n"
                 "  wtb probe --graph graph/ --endings endings/ --end TITLE\n"
                 "            [--start TITLE] [--counts] [--info] [--layer N] [--limit N]\n"
                 "            [--tsv] [--random-start] [--min-dist N] [--check] [--out FILE]\n"
                 "  wtb path  --graph graph/ --start TITLE --end TITLE [--tsv]\n"
                 "  wtb links --graph graph/ --title TITLE [--end TITLE] [--limit N] [--tsv]\n"
                 "  wtb index --graph graph/ --endings endings/ --out FILE\n"
                 "  wtb diff  --old-graph OLD/ --new-graph NEW/ --old-endings OLD/\n"
                 "            --new-endings NEW/ --out diffs/ [--threads N] [--force]\n");
}

int main(int argc, char** argv) {
    if (argc < 2) {
        usage();
        return 1;
    }
    std::string cmd = argv[1];
    if (cmd == "build") return wtb::cmd_build(argc - 1, argv + 1);
    if (cmd == "gen") return wtb::cmd_gen(argc - 1, argv + 1);
    if (cmd == "probe") return wtb::cmd_probe(argc - 1, argv + 1);
    if (cmd == "path") return wtb::cmd_path(argc - 1, argv + 1);
    if (cmd == "links") return wtb::cmd_links(argc - 1, argv + 1);
    if (cmd == "index") return wtb::cmd_index(argc - 1, argv + 1);
    if (cmd == "diff") return wtb::cmd_diff(argc - 1, argv + 1);
    if (cmd == "-h" || cmd == "--help" || cmd == "help") {
        usage();
        return 0;
    }
    std::fprintf(stderr, "wtb: unknown command '%s'\n", cmd.c_str());
    usage();
    return 1;
}
