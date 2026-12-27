// Browser front end: the same engine compiled to WebAssembly. Each web worker owns one city.
#include <memory>
#include <emscripten/emscripten.h>
#include "report.hpp"

static std::unique_ptr<Engine> engine;
static std::unique_ptr<Session> session;
static std::string reply;  // stays valid until the next call

extern "C" {

EMSCRIPTEN_KEEPALIVE void city_open(const char* network, const char* plan, int seed, double demand,
                                    double seconds, int adaptive) {
    Options o;
    o.seed = seed;
    o.demand = demand;
    o.demand_seconds = seconds;
    o.adaptive = adaptive;
    std::istringstream roads(network), timings(plan);
    session.reset();
    engine = std::make_unique<Engine>(roads, o);
    read_plan(*engine, timings);
}

EMSCRIPTEN_KEEPALIVE void city_close_roads(const char* list) {
    for (int e : read_list(list)) engine->set_closed(e, true);
}

EMSCRIPTEN_KEEPALIVE const char* city_batch() { return (reply = batch(*engine)).c_str(); }

EMSCRIPTEN_KEEPALIVE void city_live() { session = std::make_unique<Session>(*engine); }

EMSCRIPTEN_KEEPALIVE void city_command(const char* line) { session->command(line); }

EMSCRIPTEN_KEEPALIVE const char* city_frame(double real) {
    session->advance(real);
    return (reply = frame(*engine)).c_str();
}
}
