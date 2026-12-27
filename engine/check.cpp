// Checks the traffic model itself. Prints one JSON object; tests/test_engine.py judges it.
#include <cstdio>
#include <array>
#include <map>
#include <sstream>
#include "engine.hpp"

// A straight road of three parts with a side street, used where the right answer is known.
// Columns: from to length lanes speed priority signal phase inner reverse entry exit
static const char* STRAIGHT =
    "5 4 1\n"
    "0 1 400 1 13.9 4 0 0 0 -1 1 0\n"
    "1 2 400 1 13.9 4 -1 0 0 -1 0 0\n"
    "2 3 400 1 13.9 4 -1 0 0 -1 0 1\n"
    "4 1 100 1 8 1 0 1 0 -1 1 0\n";

int main(int, char** argv) {
    // 1. A queue builds at a red light for 200 s; count how fast it discharges on green.
    std::istringstream text(STRAIGHT);
    Options quiet;
    quiet.demand = 1;
    quiet.demand_seconds = 1;
    Engine road(text, quiet);
    road.vehicles.clear();
    road.signals[0].green[0] = 1e6;
    road.signals[0].green[1] = 200;
    road.signals[0].offset = 1e6 + 2 * CLEARANCE;
    for (int i = 0; i < 400; i++) {
        Vehicle v;
        v.id = i;
        v.origin = 0;
        v.destination = 2;
        v.depart = 0.1;
        road.vehicles.push_back(v);
    }
    long long early = 0;
    while (road.now < 285) {
        road.step();
        if (road.now == 215) early = road.signals[0].served[0];
    }
    double saturation = (road.signals[0].served[0] - early) * 3600.0 / 70;

    // 2. One car alone: time against distance divided by the limit.
    std::istringstream again(STRAIGHT);
    Engine empty(again, quiet);
    empty.vehicles.clear();
    empty.signals[0].green[0] = 1e6;
    Vehicle one;
    one.id = 0;
    one.origin = 0;
    one.destination = 2;
    one.depart = 5;
    empty.vehicles.push_back(one);
    while (empty.done == 0 && empty.now < 600) empty.step();
    double alone = empty.now - 5;

    // 3. The real city at rush hour, checked after every step.
    Options busy;
    busy.demand = 20000;
    busy.demand_seconds = 900;
    busy.adaptive = true;
    std::ifstream file(argv[1]);
    Engine city(file, busy);
    long long overlaps = 0, ran_red = 0, lost = 0, on_closed = 0, too_fast = 0;
    int shut = -1;
    std::vector<std::array<long long, 2>> served(city.signals.size(), {0, 0});
    std::map<int, double> red_since;
    while (city.now < 1200) {
        city.step();
        int counted = 0;
        for (int i = 0; i < (int)city.edges.size(); i++) {
            const Edge& e = city.edges[i];
            for (const auto& lane : e.lane)
                for (size_t k = 0; k < lane.size(); k++) {
                    const Vehicle& v = city.vehicles[lane[k]];
                    counted++;
                    too_fast += v.speed > 20 || v.speed < 0;
                    if (k) overlaps += city.vehicles[lane[k - 1]].pos - v.pos < CAR - 0.5;
                }
        }
        lost += counted != city.driving;
        for (size_t s = 0; s < served.size(); s++)
            for (int p : {0, 1}) {
                const Signal& g = city.signals[s];
                bool is_green = g.phase == p && city.now - g.since >= CLEARANCE;
                bool amber = g.phase != p && city.now - g.since < 3;
                if (g.served[p] != served[s][p] && !is_green && !amber) ran_red++;
                served[s][p] = g.served[p];
            }
        if (city.now == 600) {  // close the busiest road; nobody new may drive onto it
            long long most = 0;
            for (int i = 0; i < (int)city.edges.size(); i++)
                if (!city.edges[i].entry && !city.edges[i].exit && city.edges[i].entered > most)
                    most = city.edges[i].entered, shut = i;
            city.set_closed(shut, true);
            on_closed = city.edges[shut].entered;
        }
    }
    on_closed = city.edges[shut].entered - on_closed;
    printf("{\"saturation\":%.0f,\"alone\":%.1f,\"overlaps\":%lld,\"ran_red\":%lld,\"lost\":%lld,\"too_fast\":%lld,"
           "\"on_closed\":%lld,\"done\":%d}\n", saturation, alone, overlaps, ran_red, lost, too_fast, on_closed, city.done);
}
