---
title: "Stupidly stable network replication in Unreal Engine 5.7"
description: "This deep-dive will examine how Card Caboose’s C++ network architecture was designed, implemented and stress tested to survive serious network degradation."
project: Card Caboose
permalink: /blog/stupidly-stable-network-replication/
---

* Table of contents
{:toc}

## Introduction

When developing a multiplayer-focused game, network architecture is rarely a one-size-fits-all problem. Shooters and real-time strategy games demand a continuous state synchronization, client-side predictions and a very aggressive interpolation to hide any potential latency. Turn-based games, on the other hand, operate on discrete state-transitions. A player chooses an action, the rules on the server resolve the outcome, and the game advances to the next turn. 

On paper, this makes turn-based networking sound trivial. In practice, introducing hidden information, player social presence and unstable client connections often turns a simple tabletop ruleset into a complicated and fragile system problem. 

<figure>
  <video src="/images/blog_playingcard.mp4" autoplay muted loop playsinline preload="metadata" aria-label="Gameplay from Card Caboose: a hand muppet playing a card at the table in the train cabin"></video>
</figure>

Card Caboose, implemented in Unreal Engine 5.7 with the C++ module, is a 2-4 player first-person multiplayer card game developed as a student team project. The players sit around a virtual table in a train cabin as hand muppets and compete over multiple rounds using a golf-style scoring system, where the lowest score wins, separated by an interlude shop featuring drafting and live auctions. So rather than relying on a dedicated backend structure, the game runs on a listen server topology over Steam. This means one player's computer acts simultaneously as an authoritative server and a local client at the same time. Players host and join sessions using a four-character room code and move between the lobby and the game level via seamless travel, Unreal Engine's mechanism for transitioning between levels without disconnecting active network clients. 

<figure>
  <video src="/images/ListenServer.mp4" autoplay muted loop playsinline preload="metadata" aria-label="Animated diagram of a listen server topology, where one player's machine acts as both the authoritative server and a local client"></video>
  <figcaption>The topology of a listen server, the host creates a server on their machine which both they and the clients connect to.</figcaption>
</figure>

{% comment %} TODO media: Här sätter jag in en gif på en översikt av spelet med flera muppar i bakgrunden och så att man kan även se korthanden samt center pile {% endcomment %}

Designing the network layer for the project required solving two competing demands at the same time. 

* First, the core card game demands strict server authority and information hiding. Every player must observe the exact same public board state, turn order, and score totals. At the same time private hands, face-down table cards, and deck order must never leak across the network to prevent other clients from reading your cards through memory.  
* Secondly, since the game is meant to be played as a social game with talking across the table, clients will continuously transmit cosmetic proxy data, such as head rotations, pupil tracking, morph targets to simulate when the muppet speaks across Unreal's VOIP audio and so on.

Should the continuous social traffic block or delay critical commands due to high latency or packet loss, the match would break down. 

This deep-dive will examine how Card Caboose’s C++ network architecture was designed, implemented and stress tested to survive serious network degradation. Rather than simply documenting how it was built, this article will challenge its initial premise: testing whether an event-driven architecture actually works in Unreal Engine 5, exposing workarounds to control cross-actor replication, and weighing its strengths and weaknesses against other alternative multiplayer models. 

## Research Question

To evaluate if an event-driven multiplayer architecture in Unreal Engine 5 can withstand unstable connections without sacrificing responsiveness or anti-cheat guarantees, this project investigates the following primary research question:

*How do you write robust network code for a turn-based game that stays correct under severe network conditions such as high latency, packet loss, jitter and disconnects?*

This is a question we need to answer objectively rather than relying on subjective feel. I designed the network layer of Card Caboose around four measurable goals:

1. Public State Integrity: Every connected machine must always converge on the exact same public game state. They all need to display identical face-up cards on the table, the same center pile, the same active plate, and matching score totals, even when packets are delayed, reordered or dropped completely.   
2. Traffic Priority: Continuous cosmetic proxy traffic such as head rotation and voice amplitude for lip syncing, must never starve or block commands critical to the gameplay loop.  
3. Race Condition Resilience: Client-side UI and card animations must never break or desync due to race conditions in RepNotify, Unreal's callback mechanism triggered when a replicated variable updates on a client.   
4. Disconnect Recovery: If a client loses connection mid-match, the game must absorb the disconnect without crashing or softlocking the turn loop, allowing the player to rejoin and reclaim their exact state they had within a properly defined grace period. 

## Scope and Explicit Boundaries

Because Card Caboose runs on a peer-hosted listen server over Steam rather than a dedicated cloud infrastructure, two architectural features were intentionally excluded from the scope of the implementation and left as future work:

1. Host Migration: In a listen server setup, the host machine is both the server and an active player. Should the host disconnect or crash, the session will end for all connected clients. Implementing full host migration, meaning choosing a new host and reconstructing the server on a different machine mid-match, falls outside of the scope of this study due to time constraints.   
2. Engine-Level Actor Prioritization and Dormancy: Unreal Engine provides built-in actor bandwidth scheduling through NetPriority, NetUpdateFrequency and network dormancy. This project intentionally tests how far transport-level separation (i.e Reliable vs Unreliable channels) and custom RPC rate-limiting can carry a 4-player game without tuning engine-level actor dormancy or priority weights. 

## Research

Designing resilient network layers requires understanding the transport guarantees of the engine. You also need to recognize where these guarantees stop. Unreal Engine 5 ships with a replication framework built originally around fast-paced action games. Adapting it to a turn-based card game handling hidden information and continuous social presence requires finding out how both Unreal's networking primitives work as well as how alternative multiplayer architectures could solve similar problems. 

### Unreal Engine 5 Network Primitives

At the core of Unreal's multiplayer model is server authority. This means that the server holds the absolute truth of the game world. Clients send input requests and then render the replicated outcome. In Card Caboose, this runs on a listen server, where one player’s game instance acts simultaneously as both the authoritative server and a local client. While convenient for peer-to-peer sessions without cloud hosting costs, a listen server introduces an asymmetric quirk: the host executes game logic locally in memory and never triggers RepNotify callbacks, whereas remote clients will have to rely on network replication to trigger those exact same callbacks. 

To sync state and trigger actions across machines, Unreal relies on two primary mechanisms: 

* Remote Procedure Calls (RPCs): Functions invoked on one machine and executed on another. Server RPCs travel from an owning client to the server, here used for player intent such as playing a card or an item, and client RPCs travel from the server to a specific owning client, such as rejecting an invalid move. NetMulticast RPCs broadcast from the server to all connected clients. RPCs are marked either Reliable or Unreliable. Reliable RPCs are guaranteed to arrive and execute in strict FIFO order per actor channel. However, if a packet is dropped, queueing RPCs on that actor must wait for retransmission. This is kinda like standing in line to get served at the bank. On the other hand, Unreliable RPCs are fire-and-forget. Dropped packets are never resent across the network, and the system ties together those packets that actually arrive, making them useful for continuous visual updates.   
* Property Replication and RepNotify: Variables marked with Replicated or ReplicatedUsing are automatically synced from the server to clients. Unlike Reliable RPCs, property replication is eventually consistent. If a variable changes three times during a burst of packet loss, intermediate values may be skipped and only the latest value is guaranteed to converge. Replication can also be filtered per connection using various conditions. 

<figure class="figure-wide">
  <img src="/images/RPCstyle.svg" alt="Diagram comparing how packets flow through Reliable RPCs, Unreliable RPCs and State Replication">
  <figcaption>Packet flow through Reliable, Unreliable RPCs and State Replication</figcaption>
</figure>

Critically, Unreal provides no cross-actor guarantee for ordering during property replication. If the server changes the game state as well as the player state in the exact same frame, those updates may arrive on a client in separate packets and in arbitrary order. 

## Evaluating Alternative Multiplayer Architectures

Before committing to a custom hybrid model in Unreal C++, four established multiplayer architectures were evaluated against our game's constraints: 

{% comment %} TODO media: Jämföresel table mellan tick-base snapshot sync, deterministic lockstep, pure event sourcing, websocket back och vårt spels hybrid {% endcomment %}

1. Tick-Based Snapshot Synchronization: Unreal's default architecture for shooters and action games. The server replicates actor transforms and states at a fixed tick rate while clients interpolate between snapshots. This is naturally self-healing against packet loss, however continuous ticking wastes bandwidth during idle turn deliberation. Also, raw state snapshots tell a client what the board looks like right now, not how it got there. This makes card-flight animations impossible without an accompanying event history.   
2. Deterministic Lockstep: Mostly used in RTS games, where every client runs an identical simulation and exchanges only player input. The bandwidth usage is minimal, however lockstep requires bit-exact determinism across platforms and stalls every player whenever the slowest connection lags. Above all, lockstep is fundamentally incompatible with hidden-information card games: every client must hold the complete deck and opponent hand in local memory to simulate the game, making memory-reading cheats trivial.   
3. Pure Event Sourcing: Every state mutation is transmitted as an ordered stream of Reliable events, where clients reconstruct the game state by replaying the log from start to finish. This guarantees exact animation order and effortless backtracks, but it is very susceptible to packet loss. If a single event is corrupted or dropped out of sequence, every subsequent state transition breaks. This would require late-joining and reconnecting clients to replay the entire match history or request a full state snapshot, making it potentially data heavy.   
4. Dedicated HTTP/WebSocket Backend: Industry standard for pure 2D/3D card games like Hearthstone or Marvel Snap. Here, the game lives in a cloud database and turns are resolved via stateless web requests. This makes reconnects trivial and allows matches to survive even if all players disconnect simultaneously. However, decoupling game logic into a web backend would sacrifice Unreal's 3D spatial replication, VOIP routing, and low latency streaming. This is something we would not want to cut out of our game. 

Comparing these models revealed that a pure RPC-driven architecture would suffer from the same fragility as pure event sourcing, while pure tick-based replication would lack the discrete event context needed for card animation. So instead, Card Caboose tests a three-class hybrid architecture. 

Class 1 \- Gameplay Intent: Sparse, reliable server RPCs carrying minimal identifiers rather than the game's raw state. 

Class 2 \- Authoritative State: Eventually consistent property replication, acting as the single source of truth, paired with a 16-entry sequenced ring buffer strictly for driving animations forward. 

Class 3 \- Cosmetic Proxy Traffic: Frequency capped quantized Unreliable RPCs for social presence, allowing cosmetic updates to drop freely without ever blocking gameplay commands. 

<figure class="figure-wide">
  <img src="/images/hybridclass.svg" alt="Diagram of the three network classes: Gameplay Intent as reliable server RPCs, Authoritative State as property replication with a ring buffer, and Cosmetic Proxy Traffic as unreliable RPCs">
  <figcaption>Overview of the hybrid three class networking systems</figcaption>
</figure>

## The Process

To keep network authority clean and allow the team to construct UI, card visuals and 3D interactions without touching replication plumbing, the game's C++ architecture was structured around a strict separation of responsibilities. The structure can be compared to a referee with a rulebook. Reading from the rulebook, the referee is the only one allowed to change anything. The only thing the clients see is the scoreboard. 

The Rulebook consists of the CardRulesLibrary. It is a stateless blueprint function library containing pure validation functions. Because the exact same C++ functions run on both the owning client and the server, rule logic is never duplicated. Passive card effects are strictly prohibited from holding internal states or randomness. This makes it so that the client and server always evaluate identical inputs identically. 

The Referee in this case is the CardTurnManager. It is a server-only Actor Component attached to the game's standard GameMode. It does not run on tick, all transitions are driven by engine timers. When a card or item is triggered, the turn manager delegates execution to the effect queue, a server-side FIFO queue capped at 200 effects per resolution chain to prevent infinite loops. 

The Scoreboard is the gamestate and playerstate. They’re replicated actors visible to clients. The game state holds shared match data such as phase, turn order, pile count, countdown deadline and ring buffers. The player state stores per-player dedicated zone, gold, scores, items, seating index and flags used for reconnecting. 

The RPC Gateway exposes the gameplay-related RPCs for both the server and the targeted client RPCs. 

{% comment %} TODO media: Här kan jag lägga in ett diagram för spelets C++ server only klasser, ägandeklienter, och sådana som är recplicerade över alla {% endcomment %}

## Anti-Cheat with Replication Filtering

In a multiplayer card game where you need to prevent memory-reading cheats at the replication layer, the private data actually never leaves the server. The player's hand is replicated using COND\_OwnerOnly, meaning remote clients only receive information about the number of cards in a player's hand, and their card backs are rendered via a display component. 

Cards in the deck and the face-down table cards are not replicated at all. Clients receive only integer counters, and it is up to the server to keep that hidden information still hidden. When a player draws a card from the deck or the trash pile, it is delivered stripped from identity data, transmitting only the card count so that opponents cannot inspect drawn cards. At the same time, clients never send card structs or indices in the Server\_PlayCards function, they transmit only TArray\<int32\> unique instance IDs, forcing the server to look up the actual card instances itself. 

## Action lifecycle

When a player drags a card onto the center pile, the drag component runs a local state machine consisting of Idle-\>Dragging-\>Committed \| Returning-\>Idle. If the rules library approves of the move, the card enters Committed and Server\_PlayCards is invoked as the final call. This is required because a listen-server host executes the RPC synchronously in the same call stack. 

None of the server RPCs use Unreal's WithValidation keyword, which automatically kicks clients upon validation failure. Under 200ms latency, honest clients acting on slightly stale states may legitimately submit a move that became invalid milliseconds earlier. Instead, the Turn Manager responds with a soft Client\_ActionRejected RPC, smoothly returning the committed card to the player's hand, backed by a 3-second client-side timeout fallback. Similarly, turn timers replicate only the server time and countdown, while the server grants a timeout grace buffer behind the visual deadline. This allows last-second plays to survive any potential network jitter. 

<figure class="figure-wide">
  <img src="/images/actionlifecycle.svg" alt="Flow diagram of a card play: the client pre-checks the move locally, the server validates it, and the result is either a soft rejection back to the client or a state change replicated to all players">
  <figcaption>Lifecycle of a card play, from local client-side pre-check and server validation to soft rejection or state replication based on the server's single source of truth</figcaption>
</figure>

In the inter-round shop, live auctions prevent double-charging during simultaneous bids by requiring clients to pass the ExpectedBid while deducting active bids via the amount of reserved gold. 

Because the game and player state replicate on independent actor channels, clients frequently receive updates out of order during packet loss and jitter. During development this caused cards to pop into a player's hand before the flight animation had started, and animations to trigger before the center pile array updated. Instead of fighting the transport layer to enforce ordering across actors, the client was redesigned around independent receivers: 

* PostRepNotifies. Inside the gamestate, when the card moves it does not immediately broadcast its animation. It sets a boolean called bCardMovesDirty to true. Unreal invokes PostRepNotifies after all properties on the actor have updated in that network bunch. This makes sure that the center pile state is consistent before entries and the broadcasted moves are dispatched to a move queue. Once the queue has finished animating the local display pile it snaps the visuals to the authoritative replicated pile.   
* Listen-server parity. Because a listen-server host never triggers OnRep callbacks, every server state mutation ends with a NotifyStateChanged which calls a forced net update for remote clients while manually updating the game state and a new cardmove delegates locally on the host. 

```cpp
// ACardGameState.cpp - Batching RepNotifies and maintaining listen-server parity
void ACardGameState::OnRep_CardMoves()
{
    bCardMovesDirty = true;
}

void ACardGameState::PostRepNotifies()
{
    Super::PostRepNotifies();

    if (bCardMovesDirty)
    {
        bCardMovesDirty = false;
        BroadcastNewCardMoves(); // Dispatches only entries where Seq > LastBroadcastCardMoveSeq
    }
}

void ACardGameState::NotifyStateChanged()
{
    ForceNetUpdate();

    // Listen-server host never receives OnRep callbacks; broadcast locally
    if (GetNetMode() == NM_ListenServer)
    {
        OnGameStateUpdated.Broadcast();
        BroadcastNewCardMoves();
    }
}
```

## Proxy Traffic and VOIP Travel Crashes

Social presence runs across three Unreliable proxy components with the SkipOwner condition. Hand IK, head rotation and morph target replication. Because Unreliable packets never trigger retransmissions, continuous proxy traffic cannot cause head-of-line blocking on RPCs that need to be Reliable.

<figure>
  <video src="/images/MuppetMorphTargetPupil.mp4" autoplay muted loop playsinline preload="metadata" aria-label="Muppets turning their heads, tracking the speaker with their pupils and moving their mouths while talking"></video>
  <figcaption>Example on the cosmetic traffic sent across the network: Head rotation, other-muppet pupil tracking (based on who speaks the loudest and the longest) and morph targets animating the player characters mouths when they speak</figcaption>
</figure>

This carried with it some difficulties. Testing packaged builds over Steam uncovered an audio-thread crash during seamless travel. The root cause was two things: Unreal's VOIP listener components lack an owning actor and outlive the EndPlay function during the level teardown, and the listen server host always arrived in the match level first. When it did so, it activated voice channels when the remote clients were still inside the transition map, causing the program to crash. This was solved through suppressing voice activation until all client controllers reported to the listen server that their client had completely loaded into the world. 

## Results

To evaluate the state convergence and bandwidth consumption objectively without altering gameplay or replication behaviour, I implemented a passive instrumentation subsystem. This was built specifically for this study. Through console activation each game process, both on the host and connected clients, writes a separate CSV log recording and logging the State rows as well as the NETSTAT rows. The State rows are sampled every frame whenever the public state hash changed, logging the gamephase, active player ID, turn number and the center pile card count. The NETSTAT is instead sampled once per second per connection, recording ping, incoming/outgoing bandwidth and dropped packet counts.

<figure>
  <img src="/images/UENetworkEmulation.png" alt="Unreal Engine's Network Emulation settings panel in the editor, with fields for packet lag, lag variance, packet loss, ordering and duplication">
  <figcaption>Unreal Engine 5.7s Network Emulation console, allowing in-editor adjustments to stresstest the architecture</figcaption>
</figure>

Using this I set up six test profiles defined by Unreal's Network Emulation console variables to simulate different connection issues during gameplay: PktLag, PktLagVariance, PktLoss, PktOrder, and PktDup. 

Profile A: No emulation, the local baseline. Here I wanted to validate hash parity, propagation, delay, and idle/active bandwidth.

Profile B: PktLag. This profile measures state convergence and turn delay under high latency. 

Profile C: PktLag \+ PktLagVariance \+ PktLoss. This profile measures the amount of reliable retransmissions, cross-actor ordering and hand arrivals.

Profile D: extreme lag, PktLoss and PktOrder. This profile wants to pinpoint the breaking point of where the game is in a state of non-functioning due to network issues. 

Profile E: The heaviest packet loss I could throw at it, with around 1,000 dropped packets in 96 seconds. Disconnecting and rejoining was tested separately over Steam on different machines, since all players in a local PIE session share the same UniqueNetID and the logs can't tell them apart.

<figure class="figure-pair">
  <div class="figure-pair-media">
    <video src="/images/blog_incorrectrejoin.mp4" autoplay muted loop playsinline preload="metadata" aria-label="Before the fix: a player rejoins the match but the seating is not restored correctly"></video>
    <video src="/images/blog_correctrejoin.mp4" autoplay muted loop playsinline preload="metadata" aria-label="After the fix: a player rejoins the match in their original seat with their card hand intact"></video>
  </div>
  <figcaption>
    <p>Initially, the rejoin feature did not take into account which seat your player character sat upon, which complicated things. This proved to be quite an issue until I managed to lock into the seating to show correct status.</p>
    <p>If a client drops during the match, the game will give the player a 60s grace period without kicking the player and freeing up the seat, and the player can rejoin with their pre-disconnect cardhand intact.</p>
  </figcaption>
</figure>

Profile F: Two sessions back to back, one with the social proxy components turned on and one with them turned off. This profile is aimed at measuring the bandwidth share of social proxy traffic and its potential impact on gameplay latency.

### What the measurements showed

All profiles were run as 3-player sessions, with one listen-server host and two remote clients, and I only counted the part of the match after seamless travel when the game was actually being played.

| Profile | Matching state hashes | Same final state on all 3 | State delay (median / max) | Extra in-between states on clients | Ping (mean / max) | Bandwidth per client (down / up) | Packets lost (down / up) |
|---|---|---|---|---|---|---|---|
| A: Baseline | 100% (31/31) | Yes | 11.5-23.5 ms / 41.3 ms | 0 | 21.4 ms / 34.2 ms | 2.07 / 3.05 KB/s | 0 / 0 |
| B: High latency | 100% (17/17) | Yes | 248.3-257.9 ms / 300.7 ms | 0 | 496.4 ms / 625.6 ms | 1.66 / 2.81 KB/s | 0 / 0 |
| C: Lag, jitter and loss | 100% (30/30) | Yes | 346.2-351.3 ms / 1,951.5 ms | 2-4 | 725.5 ms / 1,074.2 ms | 1.44 / 2.85 KB/s | 259-278 / 352-389 |
| D: Extreme | 97.4-100% (37-38/38) | Yes | 295.4-298.0 ms / 1,356.0 ms | 2 | 632.8 ms / 1,473.9 ms | 1.81 / 2.81 KB/s | 499-533 / 556-590 |
| E: Heaviest packet loss | 96.6% (28/29) | Yes | 296.4-302.4 ms / 9,118.4 ms | 6-7 | 582.0 ms / 799.3 ms | 1.75 / 3.12 KB/s | 916-952 / 1,181-1,203 |

<figure class="figure-wide">
  <img src="/images/blog/stupidly-stable/measurements-ping.svg" alt="Bar chart of mean and max ping per profile. A: 21.4 / 34.2 ms. B: 496.4 / 625.6 ms. C: 725.5 / 1,074.2 ms. D: 632.8 / 1,473.9 ms. E: 582.0 / 799.3 ms.">
  <figcaption>Mean and max ping per profile</figcaption>
</figure>

<figure class="figure-wide">
  <img src="/images/blog/stupidly-stable/measurements-packets-lost.svg" alt="Bar chart of packets lost per client, download and upload. A and B: 0. C: 259-278 down, 352-389 up. D: 499-533 down, 556-590 up. E: 916-952 down, 1,181-1,203 up.">
  <figcaption>Packets lost per client, each bar is the midpoint of the two clients</figcaption>
</figure>

| Profile F | Activity | Client download | Client upload | State delay (median) | Matching state hashes |
|---|---|---|---|---|---|
| Social replication on | Idle | 1.20 KB/s | 1.77 KB/s | - | - |
| Social replication on | Playing | 1.25 KB/s | 1.79 KB/s | 10.6-21.3 ms | 100% (10/10) |
| Social replication off | Idle | 1.04 KB/s | 1.62 KB/s | - | - |
| Social replication off | Playing | 1.08 KB/s | 1.61 KB/s | 9.1-20.9 ms | 100% (15/15) |

<figure class="figure-wide">
  <img src="/images/blog/stupidly-stable/measurements-bandwidth-f.svg" alt="Bar chart of client bandwidth in Profile F with social replication on and off. Idle download 1.20 vs 1.04 KB/s, idle upload 1.77 vs 1.62, playing download 1.25 vs 1.08, playing upload 1.79 vs 1.61.">
  <figcaption>Client bandwidth in Profile F, with social replication on and off</figcaption>
</figure>

The most important result is that every single run ended with the host and both clients on the exact same final state, even when the ping went up to almost 1.5 seconds and over 900 packets were dropped in a 96-second window. No session crashed or softlocked the turn loop.

In Profile D and E the clients skipped one in-between state each, 1 out of 38 and 1 out of 29. This happened when two changes were made right after each other during heavy packet loss. Property replication simply delivered the latest state instead, and the clients never desynced. Had the game used pure event sourcing as its source of truth, that one skipped step would have broken the client for the rest of the match.

Without packet loss, in Profile A, B and F, the clients logged zero extra in-between states. Once jitter and packet loss came in, in Profile C to E, they logged 2-7 short-lived states. These are the exact moments where the game state and the player state arrived in separate packets, before catching up with the host again.

Finally, the social proxy traffic only cost around 0.15-0.18 KB/s, which is roughly 8-14% of the total traffic. The time it took for state changes to reach the clients was basically the same with it turned on or off, 10.6-21.3 ms compared to 9.1-20.9 ms. So the Unreliable proxy traffic never got in the way of the gameplay.

## Reflection

The initial thesis behind this game was that a turn-based game could avoid Unreal's tick-based replication overhead by relying on an event-driven RPC model. Looking at the finished C++ architecture, this turned out to be only half true. While incoming player intent is strictly driven by RPCs, outgoing state synchronization relies on standard Unreal property replication on the gamestate and the player state, which is fundamentally eventually consistent state synchronization. 

A pure RPC or event-sourced model would have been far too fragile to packet loss. If a single state-mutating event were to be dropped or arrive out of order, the client states would diverge permanently. Also, pure property replication lacked the discrete historical context required to animate sequentially. What made the game resilient was the three-class hybrid. Reliable RPCs for intent, replicated properties as the single source of truth, and a ring buffer for driving visual presentation. 

The measurements backed this up. In Profile D and E the clients skipped an in-between state, and with jitter and packet loss they logged 2-7 short-lived states where the game state and the player state arrived separately. Even so, they still ended up on the exact same final state as the host every single time. With a pure RPC stream, those skipped steps would have made the clients diverge for good, which is exactly why eventual consistency through property replication was needed.

Combining the replication with animation events brought a significant tax. Because Unreal provides no cross-actor delivery ordering between the game state and the player state, a large portion of the client codebase exists only to absorb out-of-order updates. 

Had the game been built as a traditional 2D card game backed by a WebSocket server, the entire board state could have been serialized as a single JSON payload per turn, eliminating a lot of the workarounds I had to take to achieve this network code. Yet as the game is a first person 3D tabletop game requiring realtime spatial VOIP, eye tracking and hand IK, staying inside the Unreal Replication ecosystem made this complex hybrid a worthwhile tradeoff. 

## Known flaws and limitations

Running on a player-hosted listen server means the host constantly operates at 0ms. This gives them a slight timing advantage during last-second plays. And if the host disconnects or crashes, this kills the entire session. 

We never tuned NetPriority and NetUpdateFrequency, and had to rely exclusively on the Reliable/Unreliable channel separation. While this was sufficient for four players, scaling this model up would require a lot of extra work. 

## What I wish I had time for

Since we want to move Card Caboose to a commercial release, I would have liked to have time to transition to a dedicated server. Because the rule validation system and turn authority are already decoupled from rendering, migrating from a listen server to dedicated servers would eliminate the host latency advantage and disconnection challenges. However this is at the moment not possible. 

If we were to retain peer-hosted sessions, it would be beneficial for the project if we could implement host migration. However this would mean I would have to serialize both the game state as well as all individual playerstate inventories including their hidden decks into a backup snapshot, which at the moment is a bit too time-consuming.  

## In Conclusion

Ultimately, writing robust network code for a turn-based multiplayer game in Unreal Engine 5 is not about eliminating state replication in favor of pure events. It is about separating truth from presentation. By treating Reliable RPCs strictly as player intent, keeping authoritative game state inside filtered replicated properties such as OwnerOnly, isolating social proxy data on Unreliable channels and building independent receivers on the client, the end result turned our game into a predictable tabletop experience. With extra complexity from cross-actor synchronization workarounds and the tradeoffs from using a listen-server, this three-class hybrid architecture provides a solid, resilient foundation that stays responsive under high latency and provides scalable systems for potential future dedicated server support.

All in all, the dream scenario of creating a 100% stable networking system is nearly unachievable. In the end, the player running the listen server will always have a slight advantage vs. clients connecting to it remotely. But through workarounds and hybrid setups you can set up network code in a way that still might be favorable to most of the players. Using the system implemented here allows for the stability of games running co-op without a hitch. If you however, would like to implement this in a competitive environment such as Fortnite or Counter-Strike, everybody but the player running the host machine are going to have a baaaad time. 
