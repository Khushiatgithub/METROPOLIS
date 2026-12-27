// METROPOLIS traffic engine: every vehicle is simulated individually.
//
// Vehicles follow the one ahead using the Intelligent Driver Model, obey signals, give way at
// unsignalled junctions, and choose routes by current travel time. One Engine is one city.
// Everything is deterministic: the same network, options and seed give the same result.
#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <functional>
#include <istream>
#include <queue>
#include <random>
#include <stdexcept>
#include <string>
#include <vector>

constexpr double DT = 0.5;             // seconds per step
constexpr double CAR = 4.5;            // metres
constexpr double GAP = 2.0;            // bumper gap when stopped
constexpr double ACCEL = 1.8, BRAKE = 2.5, HEADWAY = 1.2;
constexpr double LOOK = 90.0;          // how far ahead a driver looks
constexpr double SENSOR = 100.0;       // queue detectors cover this much road before a signal
constexpr double CLEARANCE = 4.0;      // amber plus all-red between phases
constexpr double MIN_GREEN = 8.0, MAX_GREEN = 90.0;
constexpr double WORTH_IT = 3.0;       // how much more pressure justifies changing the lights
constexpr double INF = 1e18;
constexpr float FAR = 1e9f;

struct Edge {
    int from, to, lanes, priority, signal, phase, reverse;
    double length, speed;
    bool inner, entry, exit;           // inside a signalled junction; starts / ends at the map edge
    bool closed = false;
    double cost = 0;                   // smoothed travel time, used for routing
    long long entered = 0;
    std::vector<std::vector<int>> lane;  // vehicle ids, front of the queue first
};

struct Vehicle {
    int id, origin, destination;
    double depart;
    int edge = -1, lane = 0;
    double pos = 0, speed = 0, entered_edge = 0, stopped_since = -1, finished = -1;
    std::vector<int> route;            // edges still ahead, next one last
    bool navigates = false;            // reroutes during the trip
    long long last_step = -1;          // a car entering a road handled later must not move twice
    enum State { Future, Waiting, Driving, Done, Unreachable } state = Future;
};

struct Signal {
    int phase = 0;
    double since = 0;                  // start of the current phase, including clearance
    double green[2] = {30, 30};        // used by the fixed timer
    double offset = 0;
    std::vector<int> approaches[2];
    long long served[2] = {0, 0};
};

struct Options {
    int seed = 1;
    double demand = 5000;              // trips per hour
    double demand_seconds = 1800;
    bool adaptive = false;
    double navigation = 0.5;           // share of drivers who reroute on the way
};

class Engine {
public:
    std::vector<Edge> edges;
    std::vector<Signal> signals;
    std::vector<Vehicle> vehicles;     // every trip, in order of departure
    std::vector<std::vector<int>> out, in;
    Options options;
    double now = 0;
    int driving = 0, done = 0, unreachable = 0;

    Engine(std::istream& network, Options o) : options(o), random_(o.seed) {
        int nodes, edge_count, signal_count;
        if (!(network >> nodes >> edge_count >> signal_count)) throw std::runtime_error("bad network file");
        out.resize(nodes);
        in.resize(nodes);
        signals.resize(signal_count);
        for (int i = 0; i < edge_count; i++) {
            Edge e;
            if (!(network >> e.from >> e.to >> e.length >> e.lanes >> e.speed >> e.priority >> e.signal >>
                  e.phase >> e.inner >> e.reverse >> e.entry >> e.exit))
                throw std::runtime_error("bad network file");
            e.lane.resize(e.lanes);
            e.cost = free_time(e);
            out[e.from].push_back(i);
            in[e.to].push_back(i);
            if (e.signal >= 0) signals[e.signal].approaches[e.phase].push_back(i);
            edges.push_back(e);
        }
        merged_from_.assign(edge_count, -1);
        merged_at_.assign(edge_count, -INF);
        best_.resize(edge_count);
        previous_.resize(edge_count);
        seen_.resize(edge_count);
        empty_time_.resize(edge_count);
        prepare_demand();
    }

    // Trips are drawn from a generator of their own, so a closure or a different signal policy
    // never changes who travels: scenarios with the same seed compare the same trips.
    void add_demand(double from, double seconds) {
        std::exponential_distribution<double> gap(options.demand / 3600);
        std::uniform_real_distribution<double> unit(0, 1);
        for (double t = from + gap(random_); t < from + seconds; t += gap(random_)) {
            Vehicle v;
            v.id = (int)vehicles.size();
            v.depart = t;
            bool starts_inside = unit(random_) < 0.2, ends_inside = unit(random_) < 0.2;
            do {
                v.origin = pick(starts_inside ? local_ : entries_);
                v.destination = pick(ends_inside ? local_ : exits_);
            } while (v.origin == v.destination || edges[v.origin].reverse == v.destination ||
                     empty_road_time(v.destination)[v.origin] >= FAR);  // whatever is closed today
            v.navigates = unit(random_) < options.navigation;
            vehicles.push_back(v);
        }
    }

    void step() {
        now += DT;
        for (auto& s : signals) options.adaptive ? run_adaptive(s) : run_fixed(s);
        release();
        for (int e = 0; e < (int)edges.size(); e++)
            for (int l = 0; l < edges[e].lanes; l++) move_lane(e, l);
        if (++steps_ % 20 == 0) update_costs();
        if (steps_ % 60 == 0) reroute_some();
    }

    void set_closed(int e, bool closed) {
        edges.at(e).closed = closed;
        if (!closed) return;
        for (auto& v : vehicles)
            if (v.state == Vehicle::Driving && std::find(v.route.begin(), v.route.end(), e) != v.route.end())
                if (!plan(v, v.edge)) v.state = Vehicle::Unreachable;  // removed when its lane next moves
    }

    bool green(const Edge& e) const {
        if (e.signal < 0) return true;
        const Signal& s = signals[e.signal];
        return s.phase == e.phase && now - s.since >= CLEARANCE;
    }

    // Fastest route from the end of `start` to `destination`, without U-turns except at dead ends.
    // A* search. The estimate is the exact time on an empty, fully open network; congestion and
    // closures only ever add to that, so the route found is optimal.
    bool find_route(int start, int destination, std::vector<int>& route, double* total = nullptr) {
        const auto& least = empty_road_time(destination);
        if (edges[destination].closed || least[start] >= FAR) return false;
        search_++;
        open_.clear();
        auto later = [](const Open& a, const Open& b) { return a.estimate > b.estimate; };
        auto reach = [&](int e, double cost, int from) {
            if (seen_[e] == search_ && cost >= best_[e]) return;
            seen_[e] = search_;
            best_[e] = cost;
            previous_[e] = from;
            open_.push_back({cost + least[e], cost, e});
            std::push_heap(open_.begin(), open_.end(), later);
        };
        reach(start, 0, -1);
        while (!open_.empty()) {
            std::pop_heap(open_.begin(), open_.end(), later);
            Open here = open_.back();
            open_.pop_back();
            int e = here.edge;
            if (here.cost > best_[e]) continue;
            if (e == destination) {
                route.clear();
                for (; e != start; e = previous_[e]) route.push_back(e);
                if (total) *total = here.cost;
                return true;
            }
            for (int n : out[edges[e].to])
                if (!edges[n].closed && least[n] < FAR && allowed(e, n)) reach(n, here.cost + edges[n].cost, e);
        }
        return false;
    }

    // Time from the end of every road to the end of `destination` with no traffic and no closures.
    const std::vector<float>& empty_road_time(int destination) {
        auto& time = empty_time_[destination];
        if (!time.empty()) return time;
        time.assign(edges.size(), FAR);
        std::priority_queue<std::pair<float, int>, std::vector<std::pair<float, int>>, std::greater<>> open;
        time[destination] = 0;
        open.push({0.f, destination});
        while (!open.empty()) {
            auto [t, e] = open.top();
            open.pop();
            if (t > time[e]) continue;
            // Rounded down a little: the estimate must never exceed the true time.
            float before = t + (float)(free_time(edges[e]) * 0.9999);
            for (int p : in[edges[e].from])
                if (allowed(p, e) && before < time[p]) time[p] = before, open.push({before, p});
        }
        return time;
    }

private:
    struct Choice { std::vector<int> edge; std::vector<double> cumulative; };
    Choice entries_, exits_, local_;
    std::mt19937 random_;
    long long steps_ = 0;
    size_t next_departure_ = 0;
    std::vector<int> waiting_;
    struct Open { double estimate, cost; int edge; };
    std::vector<Open> open_;
    std::vector<double> best_, merged_at_;
    std::vector<int> previous_, merged_from_, seen_;  // seen_: which search last touched a road
    std::vector<std::vector<float>> empty_time_;
    int search_ = 0;

    bool allowed(int from, int to) const {
        return to != edges[from].reverse || out[edges[from].to].size() == 1;
    }

    static double free_time(const Edge& e) { return e.length / e.speed + (e.signal >= 0 ? 12 : 1); }

    void prepare_demand() {
        auto add = [](Choice& c, int e, double weight) {
            c.edge.push_back(e);
            c.cumulative.push_back((c.cumulative.empty() ? 0 : c.cumulative.back()) + weight);
        };
        for (int i = 0; i < (int)edges.size(); i++) {
            const Edge& e = edges[i];
            // Bigger roads carry most of the traffic across the edge of the map.
            double weight = e.lanes * std::pow(3.0, e.priority > 5 ? 4 : e.priority);
            if (e.entry) add(entries_, i, weight);
            if (e.exit) add(exits_, i, weight);
            if (!e.inner && !e.entry && !e.exit && e.length > 40) add(local_, i, e.length);
        }
        if (entries_.edge.empty() || exits_.edge.empty() || local_.edge.empty())
            throw std::runtime_error("network has nowhere for trips to start or end");
        add_demand(0, options.demand_seconds);
    }

    int pick(const Choice& c) {
        double x = std::uniform_real_distribution<double>(0, c.cumulative.back())(random_);
        size_t i = std::upper_bound(c.cumulative.begin(), c.cumulative.end(), x) - c.cumulative.begin();
        return c.edge[std::min(i, c.edge.size() - 1)];
    }

    bool plan(Vehicle& v, int from) { return find_route(from, v.destination, v.route); }

    // ---- signals ----
    void change(Signal& s) {
        s.phase = 1 - s.phase;
        s.since = now;
    }

    void run_fixed(Signal& s) {
        double cycle = s.green[0] + s.green[1] + 2 * CLEARANCE;
        double t = std::fmod(now + s.offset, cycle);
        int phase = t < CLEARANCE + s.green[0] ? 0 : 1;
        if (phase != s.phase) change(s);
    }

    // Max pressure (Varaiya, 2013): serve the approaches whose queues most exceed the queues
    // they would feed. Each junction uses only its own detectors. Every change wastes CLEARANCE
    // seconds, so the other side must need the green much more; without that, the junctions
    // change too often and do worse than fixed timers when the city is overloaded.
    void run_adaptive(Signal& s) {
        double held = now - s.since - CLEARANCE;
        if (held < MIN_GREEN) return;
        double here = pressure(s.approaches[s.phase]), there = pressure(s.approaches[1 - s.phase]);
        if (there > here * WORTH_IT + 2 || (held > MAX_GREEN && there > 0)) change(s);
    }

    double pressure(const std::vector<int>& approaches) const {
        double total = 0;
        for (int i : approaches) {
            const Edge& e = edges[i];
            for (const auto& lane : e.lane)
                for (int id : lane) {
                    const Vehicle& v = vehicles[id];
                    if (e.length - v.pos > SENSOR) break;
                    double ahead = 0;
                    for (size_t k = v.route.size(); k-- > 0;) {  // the first road beyond the junction
                        const Edge& n = edges[v.route[k]];
                        if (n.inner) continue;
                        size_t count = 0;
                        for (const auto& l : n.lane) count += l.size();
                        ahead = std::min(1.0, count * (CAR + GAP) / (n.length * n.lanes));
                        break;
                    }
                    total += 1 - ahead;
                }
        }
        return total;
    }

    // ---- entering the city ----
    void release() {
        while (next_departure_ < vehicles.size() && vehicles[next_departure_].depart <= now) {
            Vehicle& v = vehicles[next_departure_++];
            if (edges[v.origin].closed || !plan(v, v.origin)) {
                v.state = Vehicle::Unreachable;
                unreachable++;
            } else {
                v.state = Vehicle::Waiting;
                waiting_.push_back(v.id);
            }
        }
        size_t kept = 0;
        for (int id : waiting_) {
            Vehicle& v = vehicles[id];
            Edge& e = edges[v.origin];
            if (e.closed || (broken(v) && !plan(v, v.origin))) {
                v.state = Vehicle::Unreachable;
                unreachable++;
                continue;
            }
            int l = roomiest(e);
            double gap = tail_position(e, l) - CAR;
            double lead = e.lane[l].empty() ? 0 : vehicles[e.lane[l].back()].speed;
            if (gap < std::max(6.0, GAP + lead * HEADWAY)) {
                waiting_[kept++] = id;
                continue;
            }
            // Arrive at a speed that is safe behind the car in front.
            v.state = Vehicle::Driving;
            v.speed = std::min({e.speed, (gap - GAP) / HEADWAY, std::sqrt(lead * lead + 2 * BRAKE * (gap - GAP))});
            driving++;
            enter(v, v.origin, l, 0);
        }
        waiting_.resize(kept);
    }

    bool broken(const Vehicle& v) const {
        for (int e : v.route) if (edges[e].closed) return true;
        return false;
    }

    // ---- driving ----
    double tail_position(const Edge& e, int l) const {
        return e.lane[l].empty() ? INF : vehicles[e.lane[l].back()].pos;
    }

    int roomiest(const Edge& e) const {
        int best = 0;
        for (int l = 1; l < e.lanes; l++)
            if (tail_position(e, l) > tail_position(e, best)) best = l;
        return best;
    }

    void enter(Vehicle& v, int e, int l, double pos) {
        v.edge = e;
        v.lane = l;
        v.pos = pos;
        v.entered_edge = now;
        edges[e].lane[l].push_back(v.id);
        edges[e].entered++;
    }

    static double follow(double v, double limit, double gap, double lead) {
        double wanted = GAP + std::max(0.0, v * HEADWAY + v * (v - lead) / (2 * std::sqrt(ACCEL * BRAKE)));
        double ratio = v / limit, free = ratio * ratio * ratio * ratio, near = wanted / std::max(gap, 0.1);
        return ACCEL * (1 - free - near * near);
    }

    // Distance to the nearest thing `v` must stop for or follow, that thing's speed, and how far
    // `v` may travel at most this step whatever its speed.
    void look_ahead(const Vehicle& v, double& gap, double& lead, double& room) const {
        const Edge* e = &edges[v.edge];
        double distance = e->length - v.pos;  // to the end of the road being examined
        gap = room = INF;
        lead = 0;
        for (size_t k = v.route.size(); k > 0 && distance < LOOK; k--) {
            const Edge& n = edges[v.route[k - 1]];
            if (must_stop(v, *e, k, distance)) {
                gap = distance + GAP - 0.5;  // stop half a metre before the line
                room = distance - 0.05;      // and never cross it
                return;
            }
            int l = roomiest(n);
            if (!n.lane[l].empty()) {
                const Vehicle& other = vehicles[n.lane[l].back()];
                gap = distance + other.pos - CAR;
                room = gap - 0.3;
                lead = other.speed;
                return;
            }
            distance += n.length;
            e = &n;
        }
    }

    bool must_stop(const Vehicle& v, const Edge& e, size_t k, double distance) const {
        const Edge& n = edges[v.route[k - 1]];
        if (e.signal >= 0) {
            if (!green(e)) {
                const Signal& s = signals[e.signal];
                bool amber = s.phase != e.phase && now - s.since < 3;
                if (!(amber && v.speed * v.speed / (2 * 4.0) > distance)) return true;
            }
            // Keep the junction clear: wait until there is room on the far side.
            for (size_t i = k; i-- > 0;) {
                const Edge& beyond = edges[v.route[i]];
                if (beyond.inner && i > 0) continue;
                return blocked(beyond);
            }
        }
        if (k != v.route.size()) return false;  // junctions further on are judged on arrival
        if (blocked(n)) return true;
        if (e.inner || e.signal >= 0 || distance > 25) return false;
        double waited = v.stopped_since < 0 ? 0 : now - v.stopped_since;
        if (waited > 20) return false;
        double window = waited > 8 ? 1.0 : 2.5;
        int here = v.edge;
        for (int i : in[e.to]) {
            const Edge& other = edges[i];
            if (i == here || other.priority <= e.priority || i == n.reverse) continue;
            for (const auto& lane : other.lane) {
                if (lane.empty()) continue;
                const Vehicle& o = vehicles[lane.front()];
                double left = other.length - o.pos;
                if (left / std::max(o.speed, 2.0) < window && !(o.speed < 0.5 && left > 6)) return true;
            }
        }
        int target = v.route[k - 1];  // take turns when two roads feed the same one
        return merged_from_[target] != here && merged_from_[target] >= 0 && now - merged_at_[target] < 1.5;
    }

    bool blocked(const Edge& n) const {
        int l = roomiest(n);
        if (n.lane[l].empty()) return false;
        const Vehicle& last = vehicles[n.lane[l].back()];
        return last.pos < CAR + GAP + 1 && last.speed < 3;
    }

    void move_lane(int e, int l) {
        auto& lane = edges[e].lane[l];
        size_t i = 0;
        while (i < lane.size()) {
            Vehicle& v = vehicles[lane[i]];
            if (v.state == Vehicle::Unreachable) {
                lane.erase(lane.begin() + i);
                driving--;
                unreachable++;
                continue;
            }
            if (v.last_step == steps_) { i++; continue; }
            v.last_step = steps_;
            double gap, lead, room;
            if (i > 0) {
                const Vehicle& other = vehicles[lane[i - 1]];
                gap = other.pos - v.pos - CAR;
                room = gap - 0.3;
                lead = other.speed;
            } else {
                look_ahead(v, gap, lead, room);
            }
            double limit = edges[e].speed;
            double a = std::max(-8.0, follow(v.speed, limit, gap, lead));
            double speed = std::max(0.0, v.speed + a * DT);
            double travel = std::min((v.speed + speed) / 2 * DT, std::max(0.0, room));
            v.speed = std::min(speed, travel / DT * 2);
            v.pos += travel;
            if (v.speed < 0.3) {
                if (v.stopped_since < 0) v.stopped_since = now;
            } else {
                v.stopped_since = -1;
            }
            if (v.pos < edges[e].length || i > 0) {
                i++;
                continue;
            }
            lane.erase(lane.begin());
            leave(v, e);
        }
    }

    void leave(Vehicle& v, int e) {
        double over = v.pos - edges[e].length;
        if (edges[e].signal >= 0 && !v.route.empty()) signals[edges[e].signal].served[edges[e].phase]++;
        while (true) {
            if (v.route.empty()) {
                v.state = Vehicle::Done;
                v.finished = now;
                driving--;
                done++;
                return;
            }
            int next = v.route.back();
            v.route.pop_back();
            if (merged_from_[next] != e) merged_from_[next] = e;
            merged_at_[next] = now;
            Edge& n = edges[next];
            // A road shorter than one step's travel is crossed at once if it is clear.
            if (over > n.length && n.signal < 0 && n.lane[roomiest(n)].empty()) {
                n.entered++;
                over -= n.length;
                e = next;
                continue;
            }
            int l = roomiest(n);
            enter(v, next, l, std::max(0.0, std::min({over, tail_position(n, l) - CAR - 0.3, n.length - 0.05})));
            return;
        }
    }

    // ---- routing ----
    void update_costs() {
        for (Edge& e : edges) {
            double speed = 0;
            int count = 0, stopped = 0;
            for (const auto& lane : e.lane)
                for (int id : lane) {
                    speed += vehicles[id].speed;
                    stopped += vehicles[id].speed < 1;
                    count++;
                }
            double time = free_time(e);
            if (count) {
                double average = std::max(speed / count, 0.7);
                double queue = 2.0 * stopped / e.lanes;  // seconds to discharge what is queued
                time = std::max(time, std::max(e.length / average * 0.5, time + queue));
            }
            e.cost += 0.3 * (time - e.cost);
        }
    }

    void reroute_some() {
        std::vector<int> fresh;
        for (Vehicle& v : vehicles) {
            if (v.state != Vehicle::Driving || v.route.size() < 2) continue;
            bool stuck = v.stopped_since >= 0 && now - v.stopped_since > 120;
            if (!stuck && (!v.navigates || (steps_ / 60 + v.id) % 4)) continue;
            double current = 0, better;
            for (int e : v.route) current += edges[e].cost;
            if (empty_road_time(v.destination)[v.edge] >= current * 0.9) continue;  // cannot improve enough
            if (find_route(v.edge, v.destination, fresh, &better) && better < current * 0.9) v.route = fresh;
        }
    }
};
