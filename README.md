# Banter Colour Drop Game

This is a Banter SDK-powered Colour Drop game, inspired by classic minigames where players must stand on the correct colored tile to survive. The game features dynamic tile generation, multiplayer synchronization, and a scoreboard.

## How to Play

1.  **Spawn in the Lobby:** You will start in the spectator lobby area.
2.  **Read the Rules:** Check the "HOW TO PLAY" sign in the lobby for a quick overview.
3.  **Join the Game:** Stand on the green **JOIN** pad. When the host clicks **START GAME**, everyone on the pad 5 seconds later is teleported to the arena. Stand anywhere else to just watch.
4.  **Watch the Displays:** Look at the large floating displays above the arena. They will show a countdown and the **TARGET COLOR** you need to stand on.
5.  **Find Your Tile:** Quickly move to any tile on the grid that matches the target color.
6.  **Survive the Drop:** When the countdown ends, all tiles that are *not* the target color will disappear, causing anyone on the wrong tile to fall.
7.  **Repeat:** The remaining tiles will reappear, and a new round will begin with a new target color.
8.  **Last Player Standing:** The game continues until only one player remains, or until all players fall.

## Controls & Options (Lobby Buttons)

Everyone has:

*   **CLAIM HOST**
    *   Take over the game settings. If the current host is still here, it takes 30 seconds, and they can cancel it by clicking the button themselves.
*   **MUTED: True / False**
    *   Turns the countdown "tick" sound off or on, just for you.

Only the host sees:

*   **HARD MODE: ON / OFF** (not during a game)
    *   If **ON**: the tile colours reshuffle every round, and the countdown speeds up faster.
    *   If **OFF**: the tile colours stay the same for the whole game. Every game has a new board.
*   **TILE SIZE** (lobby only)
    *   Big 8x8 tiles or small 12x12 tiles.
*   **INITIAL TIMER** (not during a game)
    *   How long the first round lasts: 10, 7 or 5 seconds.
*   **START GAME**
    *   Starts the 5 second countdown for everyone on the JOIN pad.
*   **RESET**
    *   Ends the current game and goes back to the lobby.

## Scoring

A scoreboard is displayed in the lobby, tracking player performance across game sessions:

*   **Falls:** The total number of times a player has fallen from the arena.
*   **Best Normal Survival:** The longest time a player has survived in a single game session while Hard Mode was OFF.
*   **Best Hard Survival:** The longest time a player has survived in a single game session while Hard Mode was ON.

Survival times are kept separately for 8x8 and 12x12 tiles.

Scores are updated automatically and persist with the room.

## Technical Details

*   **Banter SDK:** This game is built entirely using the Banter JavaScript SDK, leveraging `GameObject`s, `Component`s (BoxCollider, BanterMaterial, BanterText, BanterAudioSource, etc.), and `spaceState` for multiplayer synchronization.
*   **Multiplayer Sync:** The core game state (current status, round, target color, random seed, timers, hard mode setting) is synchronized across all connected clients using a single `spaceState` property.
*   **Host-Driven Logic:** One player's page, the host's, drives the game's state transitions. Until someone claims host it is the client with the lowest User ID (UID), and if the host leaves, that client takes over.
*   **Player State:** Each player's own page reports when they are on the JOIN pad and when they have fallen, using trigger colliders and their position.
*   **Dynamic UI:** Game information (countdown, target color) is displayed on large, multi-directional UI elements above the arena for clear visibility from all angles.
*   **Score Persistence:** Player fall counts and best survival times are stored in `spaceState` as JSON objects per user, so they stay with the room.
