"""One footballer, driven only by its seat observation and skill receipts."""

from __future__ import annotations

import math
from dataclasses import dataclass
from time import perf_counter_ns
from typing import Mapping

from robocup_core.contracts import (
    BallSource, PilotIdentity, PilotKind, RobotCapabilities, SeatObservation,
    SkillCommand, SkillReceipt, WorldPose,
)
from workbench.team_plugins import DecisionTrace, TeamBroadcast

from .playtest import for_seat
from .strategy import select_play

Point = tuple[float, float]
RADIO_PERIOD = 0.20
RADIO_TTL = 0.75
MEMORY_S = 2.5


def clamp(x: float, limit: float) -> float:
    return max(-limit, min(limit, x))


def bearing(a: Point, b: Point) -> float:
    return math.atan2(b[1] - a[1], b[0] - a[0])


def angle(x: float) -> float:
    return math.remainder(x, math.tau)


@dataclass(frozen=True, slots=True)
class Sighting:
    xy: Point
    time: float
    velocity: Point = (0.0, 0.0)

    def predict(self, now: float) -> Point:
        dt = min(0.45, max(0.0, now - self.time))
        return self.xy[0] + dt * self.velocity[0], self.xy[1] + dt * self.velocity[1]


def camera_ball(obs: SeatObservation, pose: WorldPose) -> Sighting | None:
    ball = obs.ball
    if not (ball.visible and ball.source is BallSource.CAMERA and 0 <= ball.age_s <= 0.25):
        return None
    x, y = ball.position_robot
    c, s = math.cos(pose.yaw), math.sin(pose.yaw)
    return Sighting((pose.x + c*x - s*y, pose.y + s*x + c*y), obs.sim_time - ball.age_s)


@dataclass(frozen=True, slots=True)
class Teammate:
    xy: Point
    yaw: float
    intent: str = ""


@dataclass(frozen=True, slots=True)
class Carry:
    heading: float
    progress_x: float  # attack-relative ball position at the last meaningful advance
    progress_time: float


def arrival(player: Teammate, ball: Point) -> float:
    # Time to turn and close. A small incumbent advantage stabilizes close races.
    turn = abs(angle(bearing(player.xy, ball) - player.yaw))
    busy = player.intent in ("press", "shoot", "pass", "carry", "clear")
    return math.dist(player.xy, ball) / 1.55 + 0.32 * turn - 0.35 * busy


def lane_clearance(a: Point, b: Point, opponents: list[Point]) -> float:
    dx, dy = b[0] - a[0], b[1] - a[1]
    length2 = max(0.01, dx*dx + dy*dy)
    gap = 4.0
    for x, y in opponents:
        t = ((x - a[0])*dx + (y - a[1])*dy) / length2
        if 0.05 < t < 1.05:
            gap = min(gap, math.hypot(a[0] + dx*t - x, a[1] + dy*t - y))
    return gap


def pass_margin(ball: Point, target: Point, speed: float, receiver: Teammate,
                opponents: list[Point]) -> float:
    """Seconds of spare time before an opponent could cut the lane or reach the catch."""
    travel = math.dist(ball, target) / speed
    margin = 5.0
    for fraction in (0.25, 0.5, 0.75, 1.0):
        point = (ball[0] + (target[0] - ball[0])*fraction,
                 ball[1] + (target[1] - ball[1])*fraction)
        eta = travel * fraction
        if fraction == 1:
            eta = max(eta, arrival(receiver, target))
        for opponent in opponents:
            margin = min(margin, math.dist(opponent, point)/1.55 - eta)
    return margin


class FootballPilot:
    """A 10 Hz outfield/keeper policy with a seat-local decision trace."""

    def __init__(
        self, seat: str, team_id: int, numbers: Mapping[str, int], *,
        half_length: float = 11.0, half_width: float = 7.0, goal_width: float = 2.6,
        transmit: TeamBroadcast | None = None,
    ):
        self.identity = PilotIdentity(f"football:{seat}", PilotKind.SCRIPTED, f"Football #{numbers[seat]}")
        self.seat, self.team_id, self.numbers = seat, team_id, dict(numbers)
        self.number = numbers[seat]
        self.sign = 1 if team_id == 1 else -1
        self.hx, self.hy, self.goal = half_length, half_width, goal_width / 2
        self.transmit = transmit
        self.playtest = for_seat(team_id)
        self.seq = 0
        self.can_dribble = False
        self._reset()

    def _reset(self) -> None:
        self.generation = None
        self.intent = "idle"
        self.receiver: str | None = None
        self.target: Point | None = None
        self.sighting: Sighting | None = None
        self.last_camera: Sighting | None = None
        self._movement: dict[str, tuple[Point, float]] = {}
        self._run: tuple[Point, float] | None = None
        self._carry: Carry | None = None
        self.ball_source = "unknown"
        self.decision_time: float | None = None
        self.candidates: list[dict] = []
        self.next_decision = self.next_send = self.decision_us = 0.0
        self.last_command: SkillCommand | None = None
        self._graph_decision = None

    def on_claimed(self, capabilities: RobotCapabilities) -> None:
        self._reset()
        self.can_dribble = "dribble" in capabilities.skills

    def on_released(self, reason: str) -> None:
        self._reset()
        if self.transmit:
            self.transmit(None)

    def poll_command(self, observation: SeatObservation, receipt: SkillReceipt | None) -> SkillCommand | None:
        self.decision_us = 0.0
        now, match = observation.sim_time, observation.match
        if not observation.can_act or match.paused or match.penalty:
            if self.generation is not None:
                self.on_released("stoppage")
            return None
        if self.generation != match.generation:
            self._reset()
            self.generation = match.generation
        if now + 1e-8 < self.next_decision:
            return None
        started = perf_counter_ns()
        self.next_decision = now + 0.1
        self.decision_time = now
        self.candidates = []
        self._graph_decision = None
        command = self._decide(observation, receipt)
        if self._graph_decision:
            strategy, plan, events = self._graph_decision
            self.playtest.write(self.seat, strategy, events, observation, plan, self.intent, command)
        if self.intent != "carry":
            self._carry = None
        self.decision_us = (perf_counter_ns() - started) / 1000
        return command

    def decision_trace(self, _observation: SeatObservation) -> DecisionTrace | None:
        """Supply an optional annotation to the referee, never to teammates."""
        when, sighting = self.decision_time, self.sighting
        if when is None or self.generation is None:
            return None
        return DecisionTrace(
            generation=self.generation, sim_time=when, intent=self.intent,
            seq=self.last_command.seq if self.last_command else None,
            receiver=self.receiver, target=self.target, ball_source=self.ball_source,
            ball_observed_at=sighting.time if sighting else None,
            memory=sighting.xy if sighting else None,
            estimate=sighting.predict(when) if sighting else None,
            forecast=sighting.predict(when + 0.4) if sighting else None,
            candidates=tuple(self.candidates),
        )

    def _candidate(self, kind: str, reason: str, *, chosen: bool = False,
                   score: float | None = None, **detail) -> dict:
        """Keep comparisons local to this decision; never transmit the trace."""
        item = dict(kind=kind, reason=reason, chosen=chosen, score=score, **detail)
        self.candidates.append(item)
        return item

    def _play(self, **inputs) -> dict:
        if not self.playtest:
            return select_play(**inputs)
        strategy = self.playtest.active
        plan, events = strategy.evaluate(inputs)
        self._graph_decision = strategy, plan, events
        return plan

    def _command(self, now: float, skill: str, **params) -> SkillCommand:
        self.seq += 1
        self.last_command = SkillCommand(skill, self.seq, params, now, issuer=self.identity.pilot_id)
        return self.last_command

    def _track(self, now: float, seen: Sighting | None, reports: list[Mapping]) -> Point | None:
        if seen:
            prev = self.last_camera
            if prev and 0.04 < (dt := seen.time - prev.time) < 0.4:
                vx, vy = (seen.xy[0] - prev.xy[0])/dt, (seen.xy[1] - prev.xy[1])/dt
                if math.hypot(vx, vy) < 10:
                    seen = Sighting(seen.xy, seen.time, (vx, vy))
            self.last_camera = self.sighting = seen
            self.ball_source = "camera"
        else:
            self.ball_source = "memory"
            for report in reports:
                ball = report["ball"]
                if ball and (not self.sighting or ball[2] > self.sighting.time):
                    self.sighting = Sighting((ball[0], ball[1]), ball[2])
                    self.ball_source = "radio"
        if self.sighting and now - self.sighting.time <= MEMORY_S:
            return self.sighting.predict(now)
        self.sighting = None
        self.ball_source = "unknown"
        return None

    def _decide(self, obs: SeatObservation, receipt: SkillReceipt | None) -> SkillCommand | None:
        pose, now = obs.proprio.world_pose, obs.sim_time
        if pose is None or obs.proprio.upright_cos < 0.55 or (
            receipt and receipt.skill == "get_up" and not receipt.terminal
        ):
            if self.intent != "unavailable" and self.transmit:
                self.transmit(None)
            self.intent = "unavailable"
            self._candidate(self.intent, "recovering", chosen=True)
            self._track(now, None, [])
            self._run = None
            self.receiver = self.target = None
            return None if receipt and receipt.skill == "get_up" else self._command(now, "hold")
        seen = camera_ball(obs, pose)
        reports = [
            r for r in obs.team_radio
            if r.get("sender") in self.numbers and r["sender"] != self.seat
            and r.get("generation") == self.generation and 0 <= now - r["sent"] <= RADIO_TTL
        ]
        ball = self._track(now, seen, reports)
        current = (receipt and self.last_command and receipt.seq == self.last_command.seq
                   and receipt.skill == self.last_command.skill)
        active = receipt.skill if current and not receipt.terminal else None
        # Let the active actor handle a brief foot occlusion with its own
        # validity bit. Do not renew its command or transmit a synthetic ball.
        occluded = (active == "dribble" and self._carry and not seen
                    and self.last_camera and now - self.last_camera.time <= 0.35)
        if active == "shoot" or occluded:
            self._candidate(self.intent, "shooting" if active == "shoot" else "occlusion",
                            chosen=True, target=self.target, peer=self.receiver)
            command = None
        else:
            self.receiver = self.target = None
            if self._carry and active != "dribble":
                self._carry = None
                self.intent = "press"
            command = self._choose(obs, pose, ball, bool(seen), reports, active == "chase",
                                   bool(current and receipt.skill == "dribble" and receipt.terminal))
        if self.transmit and now + 1e-8 >= self.next_send:
            self.next_send = now + RADIO_PERIOD
            # Never relay a teammate's ball or our extrapolation as a new detection.
            self.transmit({
                "generation": self.generation, "sent": now, "pose": pose.as_tuple(),
                "ball": (*seen.xy, seen.time) if seen else None,
                "intent": self.intent, "receiver": self.receiver, "target": self.target,
            })
        return command

    def _choose(
        self, obs: SeatObservation, pose: WorldPose, ball: Point | None, visible: bool,
        reports: list[Mapping], chasing: bool, dribble_ended: bool,
    ) -> SkillCommand | None:
        now, here = obs.sim_time, (pose.x, pose.y)
        peers = {r["sender"]: Teammate(tuple(r["pose"][:2]), r["pose"][2], r["intent"]) for r in reports}
        opponents = []
        for p in obs.players:
            if not p.visible or p.age_s > 0.5:
                continue
            if p.team_id != self.team_id:
                opponents.append(p.position)
            elif p.robot_id in self.numbers and p.robot_id != self.seat:
                prior = peers.get(p.robot_id)
                peers[p.robot_id] = Teammate(p.position, p.yaw, prior.intent if prior else "")
        obstacles = opponents + [p.xy for p in peers.values()]
        # The sender's task often ends before the ball reaches us. Keep running
        # for the remaining flight, without treating the invitation as a sighting.
        offers = [r for r in reports if r["intent"] == "pass" and r["receiver"] == self.seat and r["target"]]
        if offers and self.number != 1:
            offer = max(offers, key=lambda r: r["sent"])
            self._run = tuple(offer["target"]), offer["sent"] + 1.45
        if self._run and now > self._run[1]:
            self._run = None
        if ball is None:
            plan = self._play(
                ball_known=False, invited=self._run is not None, leading=False, visible=False,
                keeper=self.number == 1, forward=self.number <= 3, own_box=False,
                carrying=False, ball_distance=0.0, goal_distance=0.0, lane=0.0,
            )
            if plan["intent"] == "receive" and self._run:
                self.intent = "receive"
                self._candidate(self.intent, "receiving", chosen=True)
                return self._move(now, pose, self._run[0], None, obstacles)
            self.intent = "search"
            self._candidate(self.intent, "lost_ball", chosen=True)
            return self._move(now, pose, self._station((0.0, 0.0)), None, obstacles)

        # A fallen or penalized teammate can still be the closest visible body.
        # Give silent players (including humans) first refusal, not a permanent bid.
        for name, peer in list(peers.items()):
            anchor, since = self._movement.get(name, (peer.xy, now))
            if math.dist(anchor, peer.xy) > 0.22:
                anchor, since = peer.xy, now
            self._movement[name] = anchor, since
            if not peer.intent and now - since > 1.5:
                del peers[name]
        players = {**peers, self.seat: Teammate(here, pose.yaw, self.intent)}
        danger = self.sign * ball[0] < -self.hx + 2.8 and abs(ball[1]) < self.goal + 1.2
        # A nearby kick or carry takes precedence over a new approach.
        # The reservation ends as soon as the ball moves out of that player's reach.
        bids = [
            (not (p.intent in ("pass", "shoot", "clear", "carry") and math.dist(p.xy, ball) < 1.7),
             arrival(p, ball), self.numbers[name], name)
            for name, p in players.items() if self.numbers[name] != 1 or danger
        ]
        winner = min(bids, default=None)
        first = winner[-1] if winner else None
        for free, eta, _, name in bids:
            if name == first:
                reason = "chosen" if free else "retained"
            elif free and not winner[0]:
                reason = "reserved"
            else:
                reason = "tie" if eta == winner[1] else "slower"
            self._candidate("bid", reason, chosen=name == first, score=eta, peer=name)
        if not danger:
            for name in players:
                if self.numbers[name] == 1:
                    self._candidate("bid", "keeper_zone", peer=name)
        distance = math.dist(here, ball)
        goal, gaps, scores = self._shot_geometry(ball, opponents)
        plan = self._play(
            ball_known=True, invited=self._run is not None, leading=first == self.seat,
            visible=visible, keeper=self.number == 1, forward=self.number <= 3,
            own_box=self.sign*ball[0] < -self.hx + 2.5, carrying=self._carry is not None,
            ball_distance=distance, goal_distance=math.dist(goal, ball), lane=gaps[goal],
        )
        action = plan["intent"]
        if action in ("shoot", "clear", "too_far", "blocked"):
            if visible and distance <= 1.55:
                self._run = None
                return self._attack(obs, pose, ball, peers, opponents, dribble_ended, plan, goal, scores)
            action = "press"
        if action == "press":
            self.intent = "press"
            self._candidate(self.intent, "approaching" if visible else "pursuing", chosen=True)
            if visible:
                self.target = ball
                return None if chasing else self._command(now, "chase")
            return self._move(now, pose, ball, ball, obstacles)

        if action == "receive" and self._run:
            self.intent = "receive"
            target = self._run[0]
            if visible and self.sighting:
                projected = self.sighting.predict(now + 0.4)
                if math.dist(projected, target) < 1.4:
                    target = projected
        else:
            self.intent = action if action in ("keeper", "support", "cover", "search") else "support"
            target = self._station(ball)
        self._candidate(self.intent, "receiving" if self.intent == "receive" else "station", chosen=True)
        return self._move(now, pose, target, ball, obstacles)

    def _station(self, ball: Point) -> Point:
        x, y = ball
        s = self.sign
        if self.number == 1:
            return -s * (self.hx - 0.85), clamp(0.32*y, self.goal - 0.22)
        forward = self.number <= 3
        wing = s if self.number % 2 == 0 else -s
        depth = s*x + (1.8 if forward else -2.8)
        if not forward:
            depth = min(depth, 0.22*self.hx)
        return s*clamp(depth, self.hx-1.7), clamp(0.4*y + wing*(2.4 if forward else 1.9), self.hy-0.8)

    def _shot_geometry(self, ball: Point, opponents: list[Point]):
        s = self.sign
        goals = [(s*self.hx, k*self.goal) for k in (0, -0.55*s, 0.55*s)]
        gaps = {p: lane_clearance(ball, p, opponents) for p in goals}
        scores = {p: gap - 0.2*abs(p[1]) for p, gap in gaps.items()}
        goal = max(goals, key=scores.get)
        return goal, gaps, scores

    def _attack(
        self, obs: SeatObservation, pose: WorldPose, ball: Point,
        peers: dict[str, Teammate], opponents: list[Point], dribble_ended: bool,
        plan: dict, goal: Point, scores: dict[Point, float],
    ) -> SkillCommand:
        s, now = self.sign, obs.sim_time
        shots = {p: self._candidate("shoot", "better_lane", score=score, target=p) for p, score in scores.items()}
        shot = shots[goal]
        pressure = min((math.dist(ball, p) for p in opponents), default=10.0)
        action = plan["intent"]
        self.intent, self.target, speed = "shoot", goal, plan.get("speed", 7.0)
        if action == "clear":
            self.intent, self.target = "clear", (0.0, math.copysign(self.hy*0.55, ball[1]))
            shot["reason"] = "clearance"
            self._candidate("clear", "clearance", chosen=True, target=self.target)
        elif action in ("too_far", "blocked"):
            shot["reason"] = action
            best = 1.3
            best_pass = None
            for name, p in peers.items():
                if self.numbers[name] == 1:
                    continue
                target = (p.xy[0] + s*0.45, p.xy[1])
                gain = s*(target[0] - ball[0])
                d = math.dist(ball, target)
                free = lane_clearance(ball, target, opponents)
                if not 1.7 < d < 6.5:
                    reason = "range"
                elif gain <= 0.7:
                    reason = "gain"
                elif free <= 0.75:
                    reason = "blocked"
                elif pressure <= 0.8:
                    reason = "pressure"
                else:
                    reason = None
                if reason:
                    self._candidate("pass", reason, peer=name, target=target)
                    continue
                kick_speed = min(4.7, 0.65*d + 0.82)
                margin = pass_margin(ball, target, kick_speed, p, opponents)
                score = gain + 0.4*min(2, margin) - 0.12*d
                reason = "intercept" if margin <= 0.12 else "low_value" if score <= 1.3 else "better_pass"
                option = self._candidate("pass", reason, peer=name, target=target, score=score, margin=margin)
                if margin > 0.12 and score > best:
                    self.intent, self.receiver, self.target = "pass", name, target
                    speed, best, best_pass = kick_speed, score, option
            # Prefer a decisive through ball, not a marginal pass that appears
            # for one radio update while we are already dribbling.
            room = 1.15
            if self._carry:
                room = min(0.75, math.dist((pose.x, pose.y), ball) + 0.08)
            if not self.can_dribble:
                self._candidate("carry", "unsupported")
            elif dribble_ended:
                self._candidate("carry", "denied")
            elif obs.ball.position_camera_flu is None:
                self._candidate("carry", "no_camera")
            elif best >= (3.6 if self._carry else 2.8):
                self._candidate("carry", "pass")
            elif s*ball[0] >= self.hx - 1.6:
                self._candidate("carry", "endline")
            elif pressure <= room:
                self._candidate("carry", "pressure")
            else:
                carry = self._advance(now, pose, ball, opponents)
                if carry:
                    if best_pass:
                        best_pass["reason"] = "carry"
                    return carry
            if best_pass:
                best_pass.update(chosen=True, reason="chosen")
            else:
                shot.update(chosen=True, reason="fallback")
        else:
            shot.update(chosen=True, reason="shot_range")
        return self._command(now, "shoot", heading_world=bearing(ball, self.target),
                             speed=speed, duration_s=1.35)

    def _advance(
        self, now: float, pose: WorldPose, ball: Point, opponents: list[Point],
    ) -> SkillCommand | None:
        x = self.sign * ball[0]
        carry = self._carry
        if carry and x < carry.progress_x + 0.25 and now - carry.progress_time >= 2.4:
            self._candidate("carry", "stalled")
            return None
        # Evaluate the next two metres, not the entire shot lane. A distant
        # keeper should not rule out a carry from midfield.
        direct = bearing(ball, (self.sign * self.hx, 0.0))
        prior = carry.heading if carry else pose.yaw
        best = None
        for offset in (0.0, 0.45, -0.45, 0.85, -0.85):
            heading = angle(direct + offset)
            dx, dy = 2 * math.cos(heading), 2 * math.sin(heading)
            target = ball[0] + dx, ball[1] + dy
            turn = abs(angle(heading - pose.yaw))
            if self.sign * dx < 0.45:
                reason = "backward"
            elif abs(target[1]) > self.hy - 0.45:
                reason = "sideline"
            elif turn > 1.35:
                reason = "turn"
            else:
                gap = lane_clearance(ball, target, opponents)
                reason = "blocked" if gap < (0.38 if carry else 0.55) else None
            if reason:
                self._candidate("carry", reason, target=target, offset=offset)
                continue
            score = min(gap, 1.25) - 0.65 * abs(offset) - 0.4 * abs(angle(heading - prior))
            lane = self._candidate("carry", "better_lane", target=target, offset=offset, score=score)
            if best is None or score > best[0]:
                best = score, heading, target, lane
        if best is None:
            return None
        _, heading, self.target, lane = best
        lane.update(chosen=True, reason="chosen")
        if carry and x < carry.progress_x + 0.25:
            self._carry = Carry(heading, carry.progress_x, carry.progress_time)
        else:
            self._carry = Carry(heading, x, now)
        self.intent, self.receiver = "carry", None
        return self._command(now, "dribble", heading_world=heading, speed=1.1)

    def _move(
        self, now: float, pose: WorldPose, target: Point, ball: Point | None,
        obstacles: list[Point],
    ) -> SkillCommand:
        # Walk can keep looking at the ball while strafing/backpedalling to a station.
        tx, ty = clamp(target[0], self.hx-0.3), clamp(target[1], self.hy-0.3)
        self.target = tx, ty
        dx, dy = tx - pose.x, ty - pose.y
        if math.hypot(dx, dy) < 0.27:
            dx = dy = 0.0
        scale = max(1.0, math.hypot(dx, dy) / 1.65)
        dx, dy = dx/scale, dy/scale
        for x, y in obstacles:
            dist = math.hypot(pose.x-x, pose.y-y)
            if 0 < dist < 1.2:
                repel = 2.5 * (1.2-dist)/dist
                dx += (pose.x-x) * repel
                dy += (pose.y-y) * repel
        c, s = math.cos(pose.yaw), math.sin(pose.yaw)
        vx, vy = c*dx + s*dy, -s*dx + c*dy
        if ball:
            here = (pose.x, pose.y)
            face = angle(bearing(here, ball) - pose.yaw)
            yaw = clamp(face, 1.1)
            pitch = clamp(math.atan2(0.92, max(0.15, math.dist(here, ball))) - 0.59, 0.56)
            turn = clamp(1.7*face, 1.65)
        else:
            phase = now*2.2 + self.number
            yaw, pitch = math.sin(phase), -0.14 + 0.35*math.cos(phase*0.5)
            turn = 0.8 if self.number % 2 else -0.8
            if self.number == 1:
                turn = clamp(angle((0 if self.sign == 1 else math.pi) - pose.yaw), 1.2)
        return self._command(now, "walk", vx=max(-0.85, min(1.55, vx)), vy=clamp(vy, 0.85),
                             vtheta=turn, head_yaw=yaw, head_pitch=pitch)
