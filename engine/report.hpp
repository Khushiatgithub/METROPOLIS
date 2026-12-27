// What the command line program and the browser build share: running a simulation, taking
// commands, and describing the result as JSON.
#pragma once
#include <chrono>
#include <cstdio>
#include <sstream>
#include "engine.hpp"

constexpr double WARM_UP = 420;  // live views start with traffic already on the roads

inline std::vector<int> read_list(const std::string& text) {
    std::vector<int> values;
    std::stringstream s(text);
    for (std::string part; std::getline(s, part, ',');) values.push_back(std::stoi(part));
    return values;
}

inline void read_plan(Engine& engine, std::istream& plan) {
    for (auto& s : engine.signals)
        if (!(plan >> s.green[0] >> s.green[1] >> s.offset)) throw std::runtime_error("bad signal plan");
}

// Simulate the whole period and return a JSON summary.
inline std::string batch(Engine& engine) {
    // Keep going after the last departure so that delayed trips are counted in full.
    double limit = engine.options.demand_seconds + 3600;
    auto start = std::chrono::steady_clock::now();
    int peak = 0;
    while (engine.now < limit && engine.done + engine.unreachable < (int)engine.vehicles.size()) {
        engine.step();
        peak = std::max(peak, engine.driving);
    }
    double wall = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
    char part[256];
    snprintf(part, sizeof part,
             "{\"trips\":%zu,\"done\":%d,\"unreachable\":%d,\"simulated\":%.1f,\"wall\":%.3f,\"peak\":%d,\"times\":[",
             engine.vehicles.size(), engine.done, engine.unreachable, engine.now, wall, peak);
    std::string text = part;
    // Door-to-door time per trip. Unfinished trips count up to the end; -1 means no route existed.
    const char* comma = "";
    for (auto& v : engine.vehicles) {
        double t = v.state == Vehicle::Unreachable ? -1 : (v.finished >= 0 ? v.finished : engine.now) - v.depart;
        snprintf(part, sizeof part, "%s%.1f", comma, t);
        text += part;
        comma = ",";
    }
    text += "],\"flow\":[";
    comma = "";
    for (auto& e : engine.edges) text += comma + std::to_string(e.entered), comma = ",";
    text += "],\"served\":[";
    comma = "";
    for (auto& s : engine.signals) {
        text += comma + ("[" + std::to_string(s.served[0])) + "," + std::to_string(s.served[1]) + "]";
        comma = ",";
    }
    return text + "]}";
}

// The state of the city right now, as JSON.
inline std::string frame(const Engine& engine) {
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
    return text;
}

// A city that keeps running and can be changed on the way.
class Session {
public:
    Engine& engine;

    explicit Session(Engine& e) : engine(e) {
        while (engine.now < WARM_UP) engine.step();
    }

    void command(const std::string& line) {
        std::stringstream s(line);
        std::string word, value;
        s >> word >> value;
        if (word == "close" || word == "open")
            for (int e : read_list(value)) engine.set_closed(e, word == "close");
        else if (word == "signals") engine.options.adaptive = value == "adaptive";
        else if (word == "speed") speed_ = std::clamp(std::stod(value), 0.0, 20.0);
        else if (word == "demand") engine.options.demand = std::clamp(std::stod(value), 100.0, 30000.0);
    }

    // Move on by `real` seconds of the viewer's time.
    void advance(double real) {
        for (owed_ += speed_ * real; owed_ >= DT; owed_ -= DT) {
            // Draw new trips a minute at a time so a change of demand takes effect quickly.
            if (engine.now + 1 > engine.options.demand_seconds) {
                engine.add_demand(engine.options.demand_seconds, 60);
                engine.options.demand_seconds += 60;
            }
            engine.step();
        }
    }

private:
    double speed_ = 4, owed_ = 0;
};
