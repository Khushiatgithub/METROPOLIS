// Command line front end.
//
//   engine NETWORK batch [options]   simulate a whole period and print one JSON summary
//   engine NETWORK live  [options]   print one JSON frame per line; read commands on stdin
#include <atomic>
#include <chrono>
#include <cstdio>
#include <deque>
#include <iostream>
#include <mutex>
#include <thread>
#include "report.hpp"

struct Arguments {
    Options options;
    std::vector<int> closed;
    std::string plan;
};

static Arguments read_arguments(int argc, char** argv) {
    Arguments a;
    for (int i = 3; i < argc; i += 2) {
        std::string key = argv[i];
        if (i + 1 >= argc) throw std::runtime_error("missing value for " + key);
        std::string value = argv[i + 1];
        if (key == "--seed") a.options.seed = std::stoi(value);
        else if (key == "--demand") a.options.demand = std::stod(value);
        else if (key == "--seconds") a.options.demand_seconds = std::stod(value);
        else if (key == "--signals") a.options.adaptive = value == "adaptive";
        else if (key == "--closed") a.closed = read_list(value);
        else if (key == "--plan") a.plan = value;
        else throw std::runtime_error("unknown option " + key);
    }
    if (!(a.options.demand > 0 && a.options.demand <= 30000)) throw std::runtime_error("demand out of range");
    return a;
}

static void live(Engine& engine) {
    std::mutex lock;
    std::deque<std::string> commands;
    std::atomic<bool> running{true};
    std::thread reader([&] {
        for (std::string line; std::getline(std::cin, line);) {
            std::lock_guard<std::mutex> hold(lock);
            commands.push_back(line);
        }
        running = false;  // the server closed the pipe
    });
    Session session(engine);
    auto next = std::chrono::steady_clock::now();
    while (running && !ferror(stdout)) {
        {
            std::lock_guard<std::mutex> hold(lock);
            for (; !commands.empty(); commands.pop_front()) session.command(commands.front());
        }
        session.advance(0.1);
        puts(frame(engine).c_str());
        fflush(stdout);
        next = std::max(next + std::chrono::milliseconds(100), std::chrono::steady_clock::now());
        std::this_thread::sleep_until(next);
    }
    reader.detach();
}

int main(int argc, char** argv) {
    try {
        if (argc < 3) throw std::runtime_error("usage: engine NETWORK batch|live [options]");
        std::ifstream network(argv[1]);
        Arguments a = read_arguments(argc, argv);
        bool is_live = std::string(argv[2]) == "live";
        if (is_live) a.options.demand_seconds = WARM_UP;
        Engine engine(network, a.options);
        if (!a.plan.empty()) {
            std::ifstream plan(a.plan);
            read_plan(engine, plan);
        }
        for (int e : a.closed) engine.set_closed(e, true);
        if (is_live) live(engine);
        else puts(batch(engine).c_str());
        fflush(stdout);
        _Exit(0);
    } catch (const std::exception& error) {
        fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
