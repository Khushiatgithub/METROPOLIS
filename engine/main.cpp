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
#include <sstream>
#include <thread>
#include "engine.hpp"

struct Arguments {
    Options options;
    std::vector<int> closed;
    std::string plan;
};

static std::vector<int> read_list(const std::string& text) {
    std::vector<int> values;
    std::stringstream s(text);
    for (std::string part; std::getline(s, part, ',');) values.push_back(std::stoi(part));
    return values;
}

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

static void read_plan(Engine& engine, const std::string& path) {
    if (path.empty()) return;
    std::ifstream file(path);
    for (auto& s : engine.signals)
        if (!(file >> s.green[0] >> s.green[1] >> s.offset)) throw std::runtime_error("bad signal plan");
}

static void batch(Engine& engine) {
    // Keep going after the last departure so that delayed trips are counted in full.
    double limit = engine.options.demand_seconds + 3600;
    auto start = std::chrono::steady_clock::now();
    int peak = 0;
    while (engine.now < limit && engine.done + engine.unreachable < (int)engine.vehicles.size()) {
        engine.step();
        peak = std::max(peak, engine.driving);
    }
    double wall = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
    printf("{\"trips\":%zu,\"done\":%d,\"unreachable\":%d,\"simulated\":%.1f,\"wall\":%.3f,\"peak\":%d,\"times\":[",
           engine.vehicles.size(), engine.done, engine.unreachable, engine.now, wall, peak);
    // Door-to-door time per trip. Unfinished trips count up to the end; -1 means no route existed.
    const char* comma = "";
    for (auto& v : engine.vehicles) {
        double t = v.state == Vehicle::Unreachable ? -1 : (v.finished >= 0 ? v.finished : engine.now) - v.depart;
        printf("%s%.1f", comma, t);
        comma = ",";
    }
    printf("],\"flow\":[");
    comma = "";
    for (auto& e : engine.edges) printf("%s%lld", comma, e.entered), comma = ",";
    printf("],\"served\":[");
    comma = "";
    for (auto& s : engine.signals) printf("%s[%lld,%lld]", comma, s.served[0], s.served[1]), comma = ",";
    printf("]}\n");
}

static void frame(Engine& engine) {
    std::string text;
    char part[96];
    double speed = 0;
    int stopped = 0;
    text = "{\"cars\":[";
    const char* comma = "";
    std::vector<int> pace(engine.edges.size(), 100);
    for (size_t e = 0; e < engine.edges.size(); e++) {
        const Edge& edge = engine.edges[e];
        double sum = 0;
        int count = 0;
        for (const auto& lane : edge.lane)
            for (int id : lane) {
                const Vehicle& v = engine.vehicles[id];
                snprintf(part, sizeof part, "%s%d,%zu,%d,%d", comma, v.id, e, v.lane, (int)(v.pos * 10));
                text += part;
                comma = ",";
                sum += v.speed;
                stopped += v.speed < 0.5;
                count++;
            }
        speed += sum;
        // Count two free-flowing cars per lane as well, so one car at a red light is not a jam.
        double spare = 2.0 * edge.lanes;
        pace[e] = std::min(100, (int)(100 * (sum / edge.speed + spare) / (count + spare)));
    }
    text += "],\"pace\":[";  // how freely each road flows, 100 is best
    comma = "";
    for (int p : pace) snprintf(part, sizeof part, "%s%d", comma, p), text += part, comma = ",";
    text += "],\"lights\":[";  // 0 or 1: that phase is green, 2: changing
    comma = "";
    for (auto& s : engine.signals) {
        snprintf(part, sizeof part, "%s%d", comma, engine.now - s.since < CLEARANCE ? 2 : s.phase);
        text += part;
        comma = ",";
    }
    snprintf(part, sizeof part, "],\"t\":%.1f,\"n\":%d,\"stopped\":%d,\"kmh\":%.1f,\"done\":%d,\"lost\":%d}", engine.now,
             engine.driving, stopped, engine.driving ? speed / engine.driving * 3.6 : 0, engine.done, engine.unreachable);
    text += part;
    puts(text.c_str());
    fflush(stdout);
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
    double speed = 4, owed = 0;
    auto next = std::chrono::steady_clock::now();
    while (engine.now < 420) engine.step();  // start with traffic already on the roads
    while (running && !ferror(stdout)) {
        {
            std::lock_guard<std::mutex> hold(lock);
            for (; !commands.empty(); commands.pop_front()) {
                std::stringstream s(commands.front());
                std::string word, value;
                s >> word >> value;
                if (word == "close" || word == "open")
                    for (int e : read_list(value)) engine.set_closed(e, word == "close");
                else if (word == "signals") engine.options.adaptive = value == "adaptive";
                else if (word == "speed") speed = std::clamp(std::stod(value), 0.0, 20.0);
                else if (word == "demand") engine.options.demand = std::clamp(std::stod(value), 100.0, 30000.0);
            }
        }
        for (owed += speed * 0.1; owed >= DT; owed -= DT) {
            // Draw new trips a minute at a time so a change of demand takes effect quickly.
            if (engine.now + 1 > engine.options.demand_seconds) {
                engine.add_demand(engine.options.demand_seconds, 60);
                engine.options.demand_seconds += 60;
            }
            engine.step();
        }
        frame(engine);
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
        if (is_live) a.options.demand_seconds = 420;
        Engine engine(network, a.options);
        read_plan(engine, a.plan);
        for (int e : a.closed) engine.set_closed(e, true);
        is_live ? live(engine) : batch(engine);
        fflush(stdout);
        _Exit(0);
    } catch (const std::exception& error) {
        fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
