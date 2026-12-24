(function () {
    let scene;

    // --- Configuration ---
    const STATE_KEY = "drop_game_state";
    const USER_DATA_KEY_PREFIX = "cd_user:";
    let GRID_SIZE = 8;
    let TILE_SIZE = 3;
    const GAME_HEIGHT = 10;
    const LOBBY_POS_RAW = { x: 0, y: 10.1, z: -40 };
    const LOBBY_SPAWN_Y = LOBBY_POS_RAW.y + 0.25; // the floor's top is 20 cm above LOBBY_POS_RAW
    const ZONE_KEY_PREFIX = "drop_zone:";  // "join" while that player stands on the JOIN pad
    const OUT_KEY_PREFIX = "drop_out:";    // the gameId of the game that player dropped out of
    // Pad on the lobby floor (x, z from the lobby centre). Stand on JOIN to be in the next
    // game; everywhere else in the lobby you just watch.
    const PAD_SIZE = 4;
    const PADS = {
        join: { x: -5, z: 0, color: [0.1, 0.75, 0.2, 1] }
    };
    const ARENA_HALF = 12;                 // both grid sizes cover the same 24 m square

    let COLORS = [
        { name: "Red", vec: [1, 0.1, 0.1, 1] },
        { name: "Green", vec: [0.1, 1, 0.1, 1] },
        { name: "Blue", vec: [0.1, 0.1, 1, 1] },
        { name: "Yellow", vec: [1, 1, 0.1, 1] },
        { name: "Magenta", vec: [1, 0.1, 1, 1] },
        { name: "Cyan", vec: [0.1, 1, 1, 1] },
        { name: "Orange", vec: [1, 0.5, 0.1, 1] },
        { name: "White", vec: [1, 1, 1, 1] }
    ];

    const TIMINGS = {
        LOBBY: 10,
        SHOWING: 7,
        DROPPED: 2,
        RESETTING: 3,
        COUNTDOWN: 5,       // after START GAME, time to step onto or off the JOIN pad
        FIRST_ROUND: 5,     // after the teleport, before the first colour shows
        LEFT_ARENA: 2000,
        HOST_STEAL_DURATION: 30000
    };

    // --- State Variables ---
    let gameState = {
        status: "LOBBY",
        round: 0,
        targetColorIndex: 0,
        seed: 0,
        endTime: 0,
        hardMode: false,
        gridMode: 'normal',
        initialCountdown: 7,
        activePlayersList: [],
        initialPlayersCount: 0,
        gameId: 0,
        winnerUid: null,
        currentHostUid: null,
        hostStealStartTime: 0,
        hostStealRequesterUid: null
    };

    let lastProcessedGameId = 0;

    let tiles = [];
    let ui = { root: null, displays: [] };
    let audio = { tick: null };
    let isLocalInArena = false;
    let isMuted = false;
    let lastFallTime = 0;
    let pendingSurvival = null;
    let dropAnim = { stand: null, group: null, tf: null, y: 0, to: 0, from: 0, start: 0, dur: 0, gravity: false, raf: 0, busy: false };
    let lastHostActionTime = 0;
    let lastSentBack = 0;
    let localPose = null;        // { x, y, z } from pose-update
    let lastZoneSent;            // what we last wrote to ZONE_KEY_PREFIX + uid
    const padLabels = {};        // join -> BanterText
    // This player's part in the current game
    let myGame = { id: 0, joined: false, arrived: false, outsideSince: 0, tries: 0, lastTeleport: 0, out: false, fell: false };

    // The room's saved game reaches the page a moment after it loads. Until it has, nothing may be
    // written: a CLAIM HOST click in that time used to replace a running game with an empty lobby.
    let started = false;         // the first sync has run
    let stateSeen = false;       // the room's saved values have arrived
    let startedAt = 0;           // (an empty room may send nothing, so don't wait forever)
    const canAct = () => started && (stateSeen || !!pub()[STATE_KEY] || steadyNow() - startedAt > 5000);

    // UI State
    let uiState = {
        leaderboardTab: 'falls', // 'falls', 'normal', 'hard'
        leaderboardSizeFilter: 'normal', // 'normal', 'small'
        leaderboardPage: 0,
        playersPerPage: 10
    };

    let uiElements = {
        muteBtn: null,
        timerBtn: null,
        hardModeBtn: null,
        boardSizeBtn: null,
        hostDisplay: null,
        leaderboardContent: null,
        leaderboardPageInfo: null,
        sizeFilterBtn: null,
        hostOnlyButtons: [],
        tabs: {},
        hostParent: null, // what the host controls are built on
        hostControlsObj: null,
        hostRoot: null
    };

    let currentGridMode = 'normal';
    let environmentElements = {
        arenaTracker: null,
        landingCollider: null,
        gridRoot: null
    };

    // Local player game session tracking
    let gameStartTime = 0;
    let gameModeAtStart = false;
    let gameGridModeAtStart = 'normal';

    // --- Utils ---
    const seededRandom = (seed) => {
        const x = Math.sin(seed) * 10000;
        return x - Math.floor(x);
    };

    const isHost = () => {
        if (!scene || !scene.localUser) return false;
        if (!gameState.currentHostUid) {
            const uids = Object.keys(scene.users || {}).sort();
            return uids.length > 0 && uids[0] === scene.localUser.uid;
        }
        return gameState.currentHostUid === scene.localUser.uid;
    };

    const cleanName = (n) => String(n || "Someone").replace(/<[^>]*>/g, '');

    // --- Initialization ---
    async function init() {
        if (scene) return;
        scene = BS.BanterScene.GetInstance();

        console.log("DROP GAME: BS Ready. Building Environment...");
        scene.On("space-state-changed", (e) => {
            // The whole room at once, not one value (which could be the echo of something we wrote).
            const c = (e && e.detail && e.detail.changes) || [];
            if (!c.length || c[0].isPublic === undefined) stateSeen = true;
        });

        const settings = new BS.SceneSettings();
        settings.EnableTeleport = false;
        settings.EnableJump = true;
        settings.EnableBirdFlight = false;
        settings.MaxOccupancy = 30;
        settings.RefreshRate = 90;
        settings.EnableHandHold = false;
        settings.ClippingPlane = new BS.Vector2(0.05, 500);
        settings.SpawnPoint = new BS.Vector4(LOBBY_POS_RAW.x, LOBBY_SPAWN_Y, LOBBY_POS_RAW.z, 0);
        settings.PhysicsSettingsLocked = true;
        settings.SettingsLocked = true;
        scene.SetSettings(settings);

        COLORS = COLORS.map(c => ({ ...c, vec: new BS.Vector4(c.vec[0], c.vec[1], c.vec[2], c.vec[3]) }));

        await buildEnvironment();
        await buildGrid();
        await setupUI();
        await setupAudio();
        await createPerformantAnimatedSkybox();

        if (!scene.unityLoaded) {
            console.log("DROP GAME: Waiting for Unity...");
            await new Promise(resolve => {
                scene.On("unity-loaded", resolve);
                window.addEventListener("unity-loaded", resolve, { once: true });
            });
        }
        console.log("DROP GAME: Unity Loaded!");

        teleportToLobby();
        setupNetworking();
        setInterval(update, 100);
        console.log("DROP GAME: Init Complete");
    }

    async function buildEnvironment() {
        const root = await new BS.GameObject({ name: "Environment" }).Async();

        // Lobby Floor
        const floor = await new BS.GameObject({ name: "SpectatorLobby", parent: root, localPosition: new BS.Vector3(LOBBY_POS_RAW.x, LOBBY_POS_RAW.y - 0.05, LOBBY_POS_RAW.z) }).Async();
        await floor.AddComponent(new BS.BanterBox({ width: 30, height: 0.5, depth: 30 }));
        await floor.AddComponent(new BS.BoxCollider({ size: new BS.Vector3(30, 0.5, 30) }));
        await floor.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.1, 0.1, 0.1, 1) }));

        // Host Display above the controls
        const hostObj = await new BS.GameObject({ name: "HostDisplay", parent: floor, localPosition: new BS.Vector3(0, 3.5, 12), localEulerAngles: new BS.Vector3(0, 0, 0) }).Async();
        uiElements.hostDisplay = await hostObj.AddComponent(new BS.BanterText({
            text: "Waiting for Unity...",
            fontSize: 5,
            color: new BS.Vector4(1, 1, 0, 1),
            horizontalAlignment: BS.HorizontalAlignment.Center
        }));

        await buildPads(floor);
        await buildRulesUI(floor);
        await buildControlsUI(floor);
        await buildLeaderboardUI(floor);

        // Arena Tracker
        const arenaTracker = await new BS.GameObject({ name: "ArenaTracker", localPosition: new BS.Vector3(0, GAME_HEIGHT + 2, 0) }).Async();
        environmentElements.arenaTracker = arenaTracker;
        await arenaTracker.AddComponent(new BS.BoxCollider({ isTrigger: true, size: new BS.Vector3(GRID_SIZE * TILE_SIZE, 5, GRID_SIZE * TILE_SIZE) }));
        await arenaTracker.AddComponent(new BS.BanterColliderEvents());
        arenaTracker.On("trigger-enter", (e) => {
            if (e.detail.user && e.detail.user.isLocal) {
                isLocalInArena = true;
                // Back after stepping over the edge: the same run goes on.
                if (gameStartTime === 0 && pendingSurvival && pendingSurvival.game === gameState.gameId && isInGame()) {
                    gameStartTime = pendingSurvival.start;
                    pendingSurvival = null;
                }
            }
        });
        arenaTracker.On("trigger-exit", (e) => {
            if (e.detail.user && e.detail.user.isLocal) {
                isLocalInArena = false;
                captureSurvival();
            }
            // The host doesn't remove anyone here. Each player's own dead zone or watchdog
            // (watchLocalPlayer) records their fall first and then reports them out (pruneActivePlayers).
            // Removing them here could end the game before that, and the fall and time were lost.
        });

        // Death Zone (big enough to be under the whole lobby as well)
        const deadZone = await new BS.GameObject({ name: "DeadZone", localPosition: new BS.Vector3(0, GAME_HEIGHT - 3, 0) }).Async();
        await deadZone.AddComponent(new BS.BoxCollider({ isTrigger: true, size: new BS.Vector3(160, 2, 160) }));
        await deadZone.AddComponent(new BS.BanterColliderEvents());
        deadZone.On("trigger-enter", (e) => {
            if (e.detail.user && e.detail.user.isLocal) {
                const now = Date.now();
                if (now - lastFallTime > 1000) {
                    lastFallTime = now;
                    // (falling off the lobby isn't a fall in the game)
                    if (myGame.joined && (gameRunning() || gameState.status === "WINNER")) recordFall();
                    reportOut("fell");
                    teleportToLobby();
                }
            } else if (e.detail.user && isHost() && gameRunning()) {
                // Their own page reports the fall (reportOut). This is only for one that doesn't.
                const uid = e.detail.user.uid, game = gameState.gameId;
                setTimeout(() => { if (isHost() && gameRunning() && gameState.gameId === game) removePlayerFromActive(uid); }, 3000);
            }
        });

        // Invisible Landing Collider
        const landingCollider = await new BS.GameObject({ name: "LandingCollider", localPosition: new BS.Vector3(0, GAME_HEIGHT - 10, 0) }).Async();
        environmentElements.landingCollider = landingCollider;
        await landingCollider.AddComponent(new BS.BoxCollider({ size: new BS.Vector3(GRID_SIZE * TILE_SIZE, 0.5, GRID_SIZE * TILE_SIZE) }));
        // await landingCollider.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(1, 1, 1, 1) }));
    }

    // JOIN pad on the lobby floor, with a floating label.
    async function buildPads(floor) {
        for (const [id, pad] of Object.entries(PADS)) {
            const obj = await new BS.GameObject({ name: `Pad_${id}`, parent: floor, localPosition: new BS.Vector3(pad.x, 0.26, pad.z) }).Async();
            await obj.AddComponent(new BS.BanterBox({ width: PAD_SIZE, height: 0.03, depth: PAD_SIZE }));
            await obj.AddComponent(new BS.BanterMaterial({ shaderName: "Unlit/Diffuse", color: new BS.Vector4(pad.color[0], pad.color[1], pad.color[2], 1) }));
            const labelObj = await new BS.GameObject({ name: `PadLabel_${id}`, parent: obj, localPosition: new BS.Vector3(0, 2.6, PAD_SIZE / 2) }).Async();
            padLabels[id] = await labelObj.AddComponent(new BS.BanterText({
                text: "JOIN",
                fontSize: 2.5,
                color: new BS.Vector4(pad.color[0] + 0.3, pad.color[1] + 0.3, pad.color[2] + 0.3, 1),
                horizontalAlignment: BS.HorizontalAlignment.Center
            }));
        }
    }

    // FireRat's shared (i) info button (credits, setup guide, donate) in a panel's top right corner.
    // Optional: if game-info.js doesn't load within a few seconds, there's no button.
    async function addInfoButton(opts) {
        const gameInfo = window.FireGameInfo || await new Promise((resolve) => {
            const s = document.createElement('script');
            s.src = 'https://firer.at/donate/game-info.js';
            s.onload = () => resolve(window.FireGameInfo || null);
            s.onerror = () => { console.log('No info button: game-info.js did not load'); resolve(null); };
            setTimeout(() => resolve(window.FireGameInfo || null), 5000);
            document.head.appendChild(s);
        });
        if (!gameInfo) return;
        try {
            await gameInfo.attach({ anchorScale: 1, game: 'Drop', guideUrl: 'https://drop.firer.at/', ...opts });
        } catch (e) { console.log('Drop' + ': could not add the info button: ' + (e && e.message || e)); }
    }

    async function buildRulesUI(parent) {
        const rulesObj = await new BS.GameObject({ 
            name: "RulesUI", 
            parent: parent, 
            localPosition: new BS.Vector3(-12, 3.0, 0), 
            localEulerAngles: new BS.Vector3(0, -90, 0) 
        }).Async();
        
        const panel = await rulesObj.AddComponent(new BS.BanterUI(new BS.Vector2(630, 540), false));
        const root = panel.CreateVisualElement();
        await root.Async();
        root.SetStyles({
            width: '100%',
            height: '100%',
            backgroundColor: '#1a1c29',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            paddingTop: '20px',
            paddingRight: '20px',
            paddingBottom: '20px',
            paddingLeft: '20px',
            borderTopLeftRadius: '10px',
            borderTopRightRadius: '10px',
            borderBottomRightRadius: '10px',
            borderBottomLeftRadius: '10px'
        });

        const title = panel.CreateLabel(undefined, root);
        await title.Async();
        title.text = 'HOW TO PLAY';
        title.SetStyles({
            fontSize: '28px',
            alignItems: 'center',
            color: '#ffcc00',
            backgroundColor: 'rgba(0,0,0,0)',
            marginBottom: '16px',
            unityFontStyleAndWeight: 'bold' // Though unity* props were warned about, Banter docs sometimes use them. If it breaks, we remove it. Wait, the user specifically said: "Never use unity* properties — all cause SetStyles to abort." So we omit it!
        });
        
        // Remove unityFontStyleAndWeight
        title.SetStyles({
            fontSize: '28px',
            textAlign: 'center',
            color: '#ffcc00',
            backgroundColor: 'rgba(0,0,0,0)',
            marginBottom: '16px'
        });

        const body = panel.CreateLabel(undefined, root);
        await body.Async();
        body.text = "1. Stand on the green JOIN pad to play. Everywhere else you just watch.\n   The Host clicks START GAME, then everyone on the pad after 5 seconds is teleported in.\n2. Look at the displays for the TARGET COLOR.\n3. Stand on a matching tile before time runs out.\n4. All other tiles will drop!\n5. Survive as long as you can.\n6. Timer get's shorter each round.\n\nHOST CONTROLS:\n- Claim Host: Take control of game settings. Anyone can claim.\n- Tile Size: Switch between an 8x8 or 12x12 grid (lobby only).\n- Initial Timer: Set the first round's duration (10s, 7s, or 5s; not during a game).\n- Hard Mode: Randomizes the board colors every round! (not during a game)\n- Reset: End the current game and return to the lobby.";
        body.SetStyles({
            fontSize: '18px',
            textAlign: 'center',
            color: '#ffffff',
            backgroundColor: 'rgba(0,0,0,0)',
            whiteSpace: 'normal'
        });
        addInfoButton({ panel, root, anchor: rulesObj, panelPixels: [630, 540], mount: { parent, position: [-12, 3.0, 0], parentScale: 1 } });
    }

    async function createUIButton(panelRef, rootRef, text, color, isHostOnly, handler) {
        const btn = panelRef.CreateButton(rootRef);
        await btn.Async();
        btn.text = text;
        btn.SetStyles({ 
            height: '60px', fontSize: '18px', backgroundColor: color, color: '#ffffff',
            marginRight: '10px', paddingTop: '0px', paddingRight: '15px', paddingBottom: '0px', paddingLeft: '15px'
        });
        btn._baseColor = color; // what it goes back to after a click
        btn.OnClick(() => {
            btn.SetStyles({ backgroundColor: '#555555' });
            setTimeout(() => btn.SetStyles({ backgroundColor: btn._baseColor }), 150);
            handler();
        });
        if (isHostOnly) {
            uiElements.hostOnlyButtons.push(btn);
        }
        return btn;
    }

    async function buildControlsUI(parent) {
        const userControlsObj = await new BS.GameObject({ 
            name: "UserControlsUI", 
            parent: parent, 
            localPosition: new BS.Vector3(0, 1.1, 3), 
            localEulerAngles: new BS.Vector3(0, 0, 0) 
        }).Async();

        const userPanel = await userControlsObj.AddComponent(new BS.BanterUI(new BS.Vector2(320, 90), false));
        const userRoot = userPanel.CreateVisualElement();
        await userRoot.Async();
        userRoot.SetStyles({
            width: '100%', height: '100%', backgroundColor: '#1a1c29', display: 'flex', flexDirection: 'row',
            alignItems: 'center', justifyContent: 'center', padding: '20px', borderRadius: '10px'
        });

        await createUIButton(userPanel, userRoot, "CLAIM HOST", '#e69900', false, () => {
            if (!canAct()) return;
            const hostPresent = gameState.currentHostUid && scene.users[gameState.currentHostUid];
            if (!hostPresent) {
                updateState({ currentHostUid: scene.localUser.uid, hostStealStartTime: 0, hostStealRequesterUid: null });
            } else if (gameState.currentHostUid === scene.localUser.uid) {
                updateState({ hostStealStartTime: 0, hostStealRequesterUid: null });
            } else if (gameState.hostStealStartTime > 0 && gameState.hostStealRequesterUid === scene.localUser.uid) {
                // Already asked: a second click doesn't start the wait again.
            } else {
                const t = netNow();
                myStealStart = { ts: t, at: steadyNow() };
                updateState({ hostStealStartTime: t, hostStealRequesterUid: scene.localUser.uid });
            }
        });

        uiElements.muteBtn = await createUIButton(userPanel, userRoot, "MUTED\nFalse", '#8033cc', false, () => {
            isMuted = !isMuted;
            uiElements.muteBtn.text = isMuted ? "MUTED\nTrue" : "MUTED\nFalse";
        });

        uiElements.hostParent = parent;
        await updateHostPanel();
    }

    // The host controls exist only for the host: they are built when the player becomes host and
    // deleted when they stop being it. (Not hidden by shrinking them to nothing: the SDK drops a
    // panel whose scale is 0, so whoever became host later had no controls.)
    let hostPanelBusy = false;
    let hostPanelRetryAt = 0;
    async function updateHostPanel() {
        if (!uiElements.hostParent || hostPanelBusy || (isHost() && canAct()) === !!uiElements.hostControlsObj || steadyNow() < hostPanelRetryAt) return;
        hostPanelBusy = true;
        try {
            if (isHost()) await buildHostPanel();
            else await deleteHostPanel();
        } catch (e) {
            console.warn("DROP GAME: could not build or delete the host controls", e);
            hostPanelRetryAt = steadyNow() + 5000;
            await deleteHostPanel().catch(() => { });
        } finally {
            hostPanelBusy = false;
        }
    }
    async function deleteHostPanel() {
        const { hostControlsObj: obj, hostRoot: root } = uiElements;
        for (const k of ["hostControlsObj", "hostRoot", "hardModeBtn", "boardSizeBtn", "timerBtn"]) uiElements[k] = null;
        uiElements.hostOnlyButtons = [];
        // The elements first: deleting only the object would leave them in the page's list.
        if (root) root.Destroy();
        await new Promise(r => setTimeout(r, 60));
        if (obj) obj.Destroy();
    }

    // What the host's buttons say: the settings of the game as it is now.
    function updateHostButtons() {
        if (uiElements.boardSizeBtn) {
            const isLobby = gameState.status === 'LOBBY';
            const sizeStr = gameState.gridMode === 'small' ? '12x12' : '8x8';
            uiElements.boardSizeBtn.text = isLobby ? `TILE SIZE\n${sizeStr}` : `TILE SIZE\n${sizeStr}\n<size=10>(LOBBY ONLY)</size>`;
            uiElements.boardSizeBtn._baseColor = isLobby ? '#1180cc' : '#444444';
            uiElements.boardSizeBtn.SetStyles({ backgroundColor: uiElements.boardSizeBtn._baseColor });
        }

        // Not during a game: a run started in normal mode could be turned into a hard mode record.
        const notNow = gameRunning() ? "\n<size=10>(NOT DURING A GAME)</size>" : "";
        if (uiElements.hardModeBtn) {
            uiElements.hardModeBtn.text = `HARD MODE\n${gameState.hardMode ? "ON" : "OFF"}${notNow}`;
            uiElements.hardModeBtn._baseColor = notNow ? '#444444' : '#cc1111';
            uiElements.hardModeBtn.SetStyles({ backgroundColor: uiElements.hardModeBtn._baseColor });
        }

        if (uiElements.timerBtn) {
            uiElements.timerBtn.text = `INITIAL TIMER\n${gameState.initialCountdown}S${notNow}`;
            uiElements.timerBtn._baseColor = notNow ? '#444444' : '#1a801a';
            uiElements.timerBtn.SetStyles({ backgroundColor: uiElements.timerBtn._baseColor });
        }
    }

    async function buildHostPanel() {
        const hostControlsObj = await new BS.GameObject({ 
            name: "HostControlsUI", 
            parent: uiElements.hostParent, 
            localPosition: new BS.Vector3(0, 2.1, 3), 
            localEulerAngles: new BS.Vector3(0, 0, 0) 
        }).Async();
        uiElements.hostControlsObj = hostControlsObj;

        const hostPanel = await hostControlsObj.AddComponent(new BS.BanterUI(new BS.Vector2(750, 90), false));
        const hostRoot = uiElements.hostRoot = hostPanel.CreateVisualElement();
        await hostRoot.Async();
        hostRoot.SetStyles({
            width: '100%', height: '100%', backgroundColor: '#1a1c29', display: 'flex', flexDirection: 'row',
            alignItems: 'center', justifyContent: 'center', padding: '20px', borderRadius: '10px'
        });

        uiElements.hardModeBtn = await createUIButton(hostPanel, hostRoot, "HARD MODE", '#cc1111', true, () => {
            if (!isHost() || gameRunning()) return;
            updateState({ hardMode: !gameState.hardMode });
        });

        uiElements.boardSizeBtn = await createUIButton(hostPanel, hostRoot, "TILE SIZE\nNORMAL", '#1180cc', true, () => {
            if (!isHost() || gameState.status !== "LOBBY") return;
            updateState({ gridMode: gameState.gridMode === 'normal' ? 'small' : 'normal' });
        });

        uiElements.timerBtn = await createUIButton(hostPanel, hostRoot, "INITIAL TIMER\n7S", '#1a801a', true, () => {
            if (!isHost() || gameRunning()) return;
            let next = 10;
            if (gameState.initialCountdown === 10) next = 7;
            else if (gameState.initialCountdown === 7) next = 5;
            else next = 10;
            updateState({ initialCountdown: next });
        });

        await createUIButton(hostPanel, hostRoot, "START GAME", '#0080ff', true, () => {
            if (!isHost()) return;
            // Starts a countdown; whoever is on the JOIN pad when it ends plays (see driveHostLogic).
            if (gameState.status === "LOBBY" || gameState.status === "WINNER") {
                updateState({ status: "COUNTDOWN", endTime: netNow() + TIMINGS.COUNTDOWN * 1000, round: 0, winnerUid: null, activePlayersList: [] });
            }
        });

        await createUIButton(hostPanel, hostRoot, "RESET", '#808080', true, () => {
            if (!isHost()) return;
            updateState({ status: "LOBBY", round: 0, winnerUid: null, activePlayersList: [] });
        });
        updateHostButtons();
    }

    async function buildLeaderboardUI(parent) {
        const boardObj = await new BS.GameObject({ 
            name: "LeaderboardUI", 
            parent: parent, 
            localPosition: new BS.Vector3(12, 2.5, 0), 
            localEulerAngles: new BS.Vector3(0, 90, 0) 
        }).Async();

        const panel = await boardObj.AddComponent(new BS.BanterUI(new BS.Vector2(500, 450), false));
        const root = panel.CreateVisualElement();
        await root.Async();
        root.SetStyles({
            width: '100%',
            height: '100%',
            backgroundColor: '#1a1c29',
            display: 'flex',
            flexDirection: 'column',
            paddingTop: '20px',
            paddingRight: '20px',
            paddingBottom: '20px',
            paddingLeft: '20px',
            borderTopLeftRadius: '10px',
            borderTopRightRadius: '10px',
            borderBottomRightRadius: '10px',
            borderBottomLeftRadius: '10px'
        });

        // Tabs Row
        const tabsRow = panel.CreateVisualElement(root);
        await tabsRow.Async();
        tabsRow.SetStyles({
            display: 'flex',
            flexDirection: 'row',
            justifyContent: 'space-between',
            marginBottom: '20px'
        });

        const createTabBtn = async (id, text) => {
            const btn = panel.CreateButton(tabsRow);
            await btn.Async();
            btn.text = text;
            btn.SetStyles({
                height: '40px',
                fontSize: '14px',
                backgroundColor: id === uiState.leaderboardTab ? '#0080ff' : '#333333',
                color: '#ffffff',
                marginRight: '10px',
                paddingTop: '0px',
                paddingRight: '10px',
                paddingBottom: '0px',
                paddingLeft: '10px'
            });
            uiElements.tabs[id] = btn;

            btn.OnClick(() => {
                uiState.leaderboardTab = id;
                uiState.leaderboardPage = 0;
                
                // Update tab colors
                Object.keys(uiElements.tabs).forEach(tabId => {
                    uiElements.tabs[tabId].SetStyles({
                        backgroundColor: tabId === id ? '#0080ff' : '#333333'
                    });
                });

                if (uiElements.sizeFilterBtn) {
                    uiElements.sizeFilterBtn.SetStyles({ display: id === 'falls' ? 'none' : 'flex' });
                }

                updateScoreboard();
            });
            return btn;
        };

        await createTabBtn('falls', 'MOST FALLS');
        await createTabBtn('normal', 'NORMAL SURVIVAL');
        await createTabBtn('hard', 'HARD SURVIVAL');

        // Content Area
        const contentArea = panel.CreateVisualElement(root);
        await contentArea.Async();
        contentArea.SetStyles({
            display: 'flex',
            flexDirection: 'column',
            flexGrow: '1',
            backgroundColor: '#0d0f17',
            paddingTop: '10px',
            paddingRight: '10px',
            paddingBottom: '10px',
            paddingLeft: '10px',
            marginBottom: '20px'
        });

        uiElements.leaderboardContent = panel.CreateLabel(undefined, contentArea);
        await uiElements.leaderboardContent.Async();
        uiElements.leaderboardContent.text = "Loading...";
        uiElements.leaderboardContent.SetStyles({
            fontSize: '18px',
            color: '#ffffff',
            backgroundColor: 'rgba(0,0,0,0)'
        });

        // Size Filter Button (only for Normal/Hard)
        uiElements.sizeFilterBtn = panel.CreateButton(contentArea);
        await uiElements.sizeFilterBtn.Async();
        uiElements.sizeFilterBtn.text = "FILTER: 8x8 (NORMAL)";
        uiElements.sizeFilterBtn.SetStyles({
            height: '30px',
            fontSize: '14px',
            backgroundColor: '#444444',
            color: '#ffffff',
            marginTop: '10px',
            display: 'none' // Hidden by default (falls tab)
        });
        uiElements.sizeFilterBtn.OnClick(() => {
            uiState.leaderboardSizeFilter = uiState.leaderboardSizeFilter === 'normal' ? 'small' : 'normal';
            uiElements.sizeFilterBtn.text = uiState.leaderboardSizeFilter === 'normal' ? "FILTER: 8x8" : "FILTER: 12x12";
            uiState.leaderboardPage = 0;
            updateScoreboard();
        });

        // Pagination Row
        const pageRow = panel.CreateVisualElement(root);
        await pageRow.Async();
        pageRow.SetStyles({
            display: 'flex',
            flexDirection: 'row',
            justifyContent: 'space-between',
            alignItems: 'center'
        });

        const prevBtn = panel.CreateButton(pageRow);
        await prevBtn.Async();
        prevBtn.text = "< PREV";
        prevBtn.SetStyles({ height: '40px', fontSize: '16px', backgroundColor: '#333333', color: '#ffffff' });
        prevBtn.OnClick(() => {
            if (uiState.leaderboardPage > 0) {
                uiState.leaderboardPage--;
                updateScoreboard();
            }
        });

        uiElements.leaderboardPageInfo = panel.CreateLabel(undefined, pageRow);
        await uiElements.leaderboardPageInfo.Async();
        uiElements.leaderboardPageInfo.text = "Page 1";
        uiElements.leaderboardPageInfo.SetStyles({
            fontSize: '16px',
            color: '#cccccc',
            backgroundColor: 'rgba(0,0,0,0)'
        });

        const nextBtn = panel.CreateButton(pageRow);
        await nextBtn.Async();
        nextBtn.text = "NEXT >";
        nextBtn.SetStyles({ height: '40px', fontSize: '16px', backgroundColor: '#333333', color: '#ffffff' });
        nextBtn.OnClick(() => {
            uiState.leaderboardPage++;
            updateScoreboard();
        });
    }

    async function buildGrid() {
        if (environmentElements.gridRoot) {
            environmentElements.gridRoot.Destroy();
        }
        // Nothing may move the old groups, or draw on tiles that aren't all there yet.
        if (dropAnim.raf) cancelAnimationFrame(dropAnim.raf);
        Object.assign(dropAnim, { stand: null, group: null, tf: null, y: 0, to: 0, raf: 0, key: null });
        tiles = [];
        const built = [];
        const gridRoot = await new BS.GameObject({ name: "GridRoot", localPosition: new BS.Vector3(0, GAME_HEIGHT, 0) }).Async();
        environmentElements.gridRoot = gridRoot;

        // Tiles sit in one of two groups at the same origin. Tiles that should fall are moved
        // into dropGroup and only that one object is animated: one update per frame instead of
        // one (or two) per tile. Rigidbodies are avoided on purpose: every property change on a
        // BanterRigidbody re-applies its velocity, which logs a Unity warning with a stack trace
        // on kinematic bodies, and that is what made each drop/reset hitch.
        const standGroup = await new BS.GameObject({ name: "StandGroup", parent: gridRoot, localPosition: new BS.Vector3(0, 0, 0) }).Async();
        const dropGroup = await new BS.GameObject({ name: "DropGroup", parent: gridRoot, localPosition: new BS.Vector3(0, 0, 0) }).Async();
        const dropTransform = await dropGroup.GetComponent(BS.CT.Transform);

        const offset = (GRID_SIZE * TILE_SIZE) / 2 - (TILE_SIZE / 2);
        const tilePromises = [];

        for (let x = 0; x < GRID_SIZE; x++) {
            for (let z = 0; z < GRID_SIZE; z++) {
                tilePromises.push((async (lx, lz) => {
                    const tile = await new BS.GameObject({
                        name: `Tile_${lx}_${lz}`, parent: standGroup,
                        localPosition: new BS.Vector3(lx * TILE_SIZE - offset, 0, lz * TILE_SIZE - offset)
                    }).Async();
                    await tile.AddComponent(new BS.BanterBox({ width: TILE_SIZE - 0.1, height: 0.4, depth: TILE_SIZE - 0.1 }));
                    await tile.AddComponent(new BS.BoxCollider({ size: new BS.Vector3(TILE_SIZE - 0.1, 0.4, TILE_SIZE - 0.1) }));
                    const mat = await tile.AddComponent(new BS.BanterMaterial("Standard", "", new BS.Vector4(1, 1, 1, 1), BS.MaterialSide.Front, false, `Tile_${lx}_${lz}`));
                    built.push({ obj: tile, mat: mat, x: lx, z: lz, colorIdx: -1, inDropGroup: false });
                })(x, z));
            }
        }
        await Promise.all(tilePromises);
        // Keep tiles in grid order so seeded colours match on every client.
        built.sort((a, b) => (a.x - b.x) || (a.z - b.z));
        Object.assign(dropAnim, { stand: standGroup, group: dropGroup, tf: dropTransform });
        tiles = built;
    }

    // Rebuilds the tiles when the host changes their size. One rebuild at a time: two at once (a quick
    // second click, or a change while still building) used to leave the tiles of both on the board.
    let gridBuild = null;
    function updateGrid() {
        if (gridBuild || !gameState.gridMode || gameState.gridMode === currentGridMode) return;
        gridBuild = (async () => {
            while (gameState.gridMode && gameState.gridMode !== currentGridMode) {
                currentGridMode = gameState.gridMode;
                if (currentGridMode === 'small') {
                    GRID_SIZE = 12;
                    TILE_SIZE = 2;
                } else {
                    GRID_SIZE = 8;
                    TILE_SIZE = 3;
                }

                tiles.forEach(t => t.obj.Destroy());
                await buildGrid();

                const newSize = GRID_SIZE * TILE_SIZE;
                if (environmentElements.arenaTracker) {
                    const col = await environmentElements.arenaTracker.GetComponent(BS.CT.BoxCollider);
                    if (col) col.size = new BS.Vector3(newSize, 5, newSize);
                }
                if (environmentElements.landingCollider) {
                    const col = await environmentElements.landingCollider.GetComponent(BS.CT.BoxCollider);
                    if (col) col.size = new BS.Vector3(newSize, 0.5, newSize);
                }
            }
        })().catch(e => console.warn("DROP GAME: could not rebuild the tiles", e)).then(() => {
            gridBuild = null;
            updateVisuals();
        });
    }

    async function setupUI() {
        const uiAnchor = await new BS.GameObject({ name: "UIAnchor", localPosition: new BS.Vector3(0, GAME_HEIGHT + 12, 0) }).Async();
        const createDisplay = async (name, pos, rot) => {
            const panel = await new BS.GameObject({ name: name, parent: uiAnchor, localPosition: pos, localEulerAngles: rot }).Async();
            const textObj = await new BS.GameObject({ name: "Label", parent: panel, localPosition: new BS.Vector3(0, 0, 0) }).Async();
            const textComp = await textObj.AddComponent(new BS.BanterText({ text: "DROP GAME", fontSize: 12, color: new BS.Vector4(1, 1, 1, 1), horizontalAlignment: BS.HorizontalAlignment.Center }));
            const cube = await new BS.GameObject({ name: "ColorCube", parent: panel, localPosition: new BS.Vector3(0, -5, 0) }).Async();
            await cube.AddComponent(new BS.BanterPlane({ width: 15, height: 5 }));
            const mat = await cube.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(1, 1, 1, 1) }));
            return { text: textComp, mat: mat, cube: cube };
        };
        ui.displays = [
            await createDisplay("DisplayN", new BS.Vector3(0, 0, 15), new BS.Vector3(0, 0, 0)),
            await createDisplay("DisplayS", new BS.Vector3(0, 0, -15), new BS.Vector3(0, 180, 0)),
            await createDisplay("DisplayE", new BS.Vector3(15, 0, 0), new BS.Vector3(0, 90, 0)),
            await createDisplay("DisplayW", new BS.Vector3(-15, 0, 0), new BS.Vector3(0, -90, 0))
        ];
    }

    async function setupAudio() {
        const audioRoot = await new BS.GameObject({ name: "Audio" }).Async();
        audio.tick = await audioRoot.AddComponent(new BS.BanterAudioSource({ volume: 0.3, loop: false, playOnAwake: false }));
    }

    function setupNetworking() {
        scene.On("pose-update", (e) => {
            const h = e && e.detail && e.detail.head;
            if (h && h.position) localPose = { x: h.position.x, y: h.position.y, z: h.position.z };
        });
        scene.On("space-state-changed", (e) => {
            if (e.detail.changes.some(c => c.property === STATE_KEY)) sync();
            updateScoreboard();
        });
        scene.On("user-left", (e) => {
            // Someone who left while on the JOIN pad isn't on it any more. Without this they were put in
            // the next game if they came back. (The player list is updated just after this event.)
            const left = e.detail.uid;
            setTimeout(() => {
                if (!scene.users[left] && isHost() && canAct() && pub()[ZONE_KEY_PREFIX + left]) scene.SetPublicSpaceProps({ [ZONE_KEY_PREFIX + left]: "" });
            }, 200);
            if (!canAct()) return;
            if (e.detail.uid === gameState.currentHostUid) {
                const uids = Object.keys(scene.users).filter(id => id !== e.detail.uid).sort();
                if (uids.length > 0 && uids[0] === scene.localUser.uid) {
                    updateState({ currentHostUid: scene.localUser.uid, hostStealStartTime: 0, hostStealRequesterUid: null });
                }
            }
            if (isHost()) {
                if (e.detail.uid === gameState.hostStealRequesterUid) {
                    updateState({ hostStealStartTime: 0, hostStealRequesterUid: null });
                }
                removePlayerFromActive(e.detail.uid);
            }
        });
        sync();
        started = true;
        startedAt = steadyNow();
        updateScoreboard();
    }

    function sync() {
        const raw = scene.spaceState.public[STATE_KEY];
        if (!raw) return;
        // (a saved state that isn't a game state is ignored: the game carries on with the last good one)
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) { console.warn("Drop: saved state didn't parse", e); }
        if (!parsed || typeof parsed !== 'object') return;
        gameState = parsed;
        notePhase();
        updateVisuals();

        updateGrid();
        updateHostButtons();
        updateHostPanel();

        if (gameState.gameId && gameState.gameId !== lastProcessedGameId) {
            lastProcessedGameId = gameState.gameId;
            myGame = { id: gameState.gameId, joined: false, arrived: false, outsideSince: 0, tries: 0, lastTeleport: 0, out: false, fell: false };
            pendingSurvival = null;
            myGame.joined = isInGame();
            // (while the tiles are being rebuilt, watchLocalPlayer does it once they are there)
            if (myGame.joined && !gridBuild) teleportIntoArena();
        }
    }

    // --- Joining, teleporting and dropping out ---
    const pub = () => (scene.spaceState && scene.spaceState.public) || {};
    const gameRunning = () => ["RESETTING", "SHOWING", "DROPPED"].includes(gameState.status) && !!gameState.gameId;
    const isInGame = () => gameRunning() && myGame.id === gameState.gameId && (gameState.activePlayersList || []).includes(scene.localUser.uid) && !myGame.out;

    function poseInArena() {
        const p = localPose;
        return !!p && Math.abs(p.x) < ARENA_HALF + 0.5 && Math.abs(p.z) < ARENA_HALF + 0.5 && p.y > GAME_HEIGHT - 1.5 && p.y < GAME_HEIGHT + 8;
    }

    // Which lobby pad you're standing on, if any (desktop reports about foot height, VR the real head).
    function localPad() {
        const p = localPose;
        if (!p) return null;
        const dy = p.y - LOBBY_POS_RAW.y;
        if (dy < -1 || dy > 2.8) return null;
        for (const [id, pad] of Object.entries(PADS)) {
            if (Math.abs(p.x - (LOBBY_POS_RAW.x + pad.x)) <= PAD_SIZE / 2 && Math.abs(p.z - (LOBBY_POS_RAW.z + pad.z)) <= PAD_SIZE / 2) return id;
        }
        return null;
    }

    const joiners = () => Object.keys(scene.users || {}).filter(uid => pub()[ZONE_KEY_PREFIX + uid] === "join").sort();

    function teleportToLobby() {
        scene.TeleportTo(new BS.Vector3(LOBBY_POS_RAW.x, LOBBY_SPAWN_Y, LOBBY_POS_RAW.z), 0, true);
    }

    // Raise the tiles at once (they may still be down from the last game, which made you fall straight
    // through to the lobby on START), then teleport onto them.
    function teleportIntoArena() {
        // Only before the first round: a retry later must not pull up tiles that are dropping.
        if (dropAnim.tf && gameState.status === "RESETTING" && !gameState.round) {
            if (dropAnim.raf) { cancelAnimationFrame(dropAnim.raf); dropAnim.raf = 0; }
            dropAnim.y = 0; dropAnim.to = 0;
            dropAnim.tf.localPosition = new BS.Vector3(0, 0, 0);
        }
        myGame.tries++;
        myGame.lastTeleport = steadyNow();
        const rx = (Math.random() * 6) - 3;
        const rz = (Math.random() * 6) - 3;
        scene.TeleportTo(new BS.Vector3(rx, GAME_HEIGHT + 2, rz), 0, true);
    }

    // Save the fall and the run's survival time (shared by the dead zone and the watchdog).
    function recordFall() {
        if (myGame.fell) return; // once per game
        myGame.fell = true;
        const now = Date.now();
        captureSurvival();
        const run = (pendingSurvival && now - pendingSurvival.at < 10000) ? pendingSurvival : null;
        pendingSurvival = null;
        updateUserStats(run ? run.time : 0, run ? run.hard : gameModeAtStart, run ? run.grid : gameGridModeAtStart, true);
    }

    // Tell the host you're out of this game, so it ends when nobody is left on the tiles.
    function reportOut(why) {
        if (!gameRunning() || myGame.out || !(gameState.activePlayersList || []).includes(scene.localUser.uid)) return;
        myGame.out = true;
        console.log(`DROP GAME: out of game ${gameState.gameId} (${why})`);
        scene.SetPublicSpaceProps({ [OUT_KEY_PREFIX + scene.localUser.uid]: String(gameState.gameId) });
    }

    // Runs every update: keeps your pad up to date for the host, retries a teleport that didn't land,
    // and counts you out if you've left the tiles some way the dead zone didn't catch.
    function watchLocalPlayer(now) {
        const uid = scene.localUser && scene.localUser.uid;
        if (!uid) return;
        const zone = localPad() === "join" ? "join" : "";
        if (zone !== lastZoneSent) {
            lastZoneSent = zone;
            scene.SetPublicSpaceProps({ [ZONE_KEY_PREFIX + uid]: zone });
        }

        if (!localPose) return;
        // The host sees the game it just started before the room has confirmed it (sync sets myGame then).
        if (gameRunning() && myGame.id !== gameState.gameId) return;
        if (!isInGame()) {
            // Not playing but on the tiles (the winner after the game, or after a reset): back to the
            // lobby, so nobody stands in the arena during a game they aren't in.
            if (poseInArena() && gameState.status !== "WINNER" && now - lastSentBack > 3000) {
                lastSentBack = now;
                // Taken off the player list while still on the tiles (e.g. the host's own collider saw
                // them leave): count it as a fall and keep the run, as the dead zone would have.
                if (gameRunning() && myGame.joined && !myGame.out) { myGame.out = true; recordFall(); }
                teleportToLobby();
            }
            return;
        }
        if (poseInArena()) {
            myGame.arrived = true;
            myGame.outsideSince = 0;
        } else if (myGame.arrived) {
            if (!myGame.outsideSince) myGame.outsideSince = now;
            else if (now - myGame.outsideSince > TIMINGS.LEFT_ARENA) {
                recordFall();
                reportOut("left the arena");
                teleportToLobby();
            }
        } else if (!gridBuild && now - myGame.lastTeleport > 2500) {
            // Position updates lag a teleport a little; after that, try again, then give up.
            if (myGame.tries < 3) teleportIntoArena();
            else { reportOut("never reached the arena"); teleportToLobby(); }
        }
    }

    // Host: drop players who are out or have left the space.
    function pruneActivePlayers() {
        if (!gameRunning()) return;
        if (!(gameState.activePlayersList || []).length) { updateState({ status: "LOBBY", round: 0 }); return; }
        const p = pub();
        const gone = (gameState.activePlayersList || []).filter(uid => !scene.users[uid] || p[OUT_KEY_PREFIX + uid] === String(gameState.gameId));
        if (gone.length) removePlayersFromActive(gone);
    }

    function updatePadLabels(now) {
        if (!padLabels.join) return;
        const n = joiners().length;
        const who = `${n} player${n === 1 ? "" : "s"} on the pad`;
        let join = `JOIN\n${who}`;
        if (gameState.status === "COUNTDOWN") join = `JOIN\nStarting in ${Math.max(0, Math.ceil(msLeft() / 1000))}\n${who}`;
        else if (gameRunning()) join = `JOIN\nnext game\n${who}`;
        else join = `JOIN\nHost presses START\n${who}`;
        if (padLabels.join._t !== join) { padLabels.join._t = join; padLabels.join.text = join; }
    }

    // --- Tile drop / rise animation (moves only the drop group) ---
    const DROP_DEPTH = -9.5;   // rests on the landing collider
    const RISE_MS = 1500;

    function animateDropGroup(to, gravity) {
        if (!dropAnim.tf) return;
        if (dropAnim.to === to && (dropAnim.raf || dropAnim.y === to)) return;
        dropAnim.from = dropAnim.y;
        dropAnim.to = to;
        dropAnim.gravity = gravity;
        dropAnim.start = performance.now();
        dropAnim.dur = gravity ? Math.sqrt(2 * Math.abs(to - dropAnim.from) / 9.81) * 1000 : RISE_MS;
        if (!dropAnim.raf) dropAnim.raf = requestAnimationFrame(stepDropGroup);
    }

    function stepDropGroup() {
        const t = Math.min(1, (performance.now() - dropAnim.start) / Math.max(1, dropAnim.dur));
        const k = dropAnim.gravity ? t * t : 1 - (1 - t) * (1 - t);
        dropAnim.y = dropAnim.from + (dropAnim.to - dropAnim.from) * k;
        dropAnim.tf.localPosition = new BS.Vector3(0, dropAnim.y, 0);
        dropAnim.raf = t < 1 ? requestAnimationFrame(stepDropGroup) : 0;
    }

    // Put the tiles that are not the target colour into the drop group, then let it fall.
    async function startDrop() {
        // Once per round. (Not "are the tiles down already": if a round was missed on a bad connection
        // they may be the last round's tiles.)
        const key = `${gameState.gameId}:${gameState.round}`;
        if (dropAnim.busy || !dropAnim.tf || dropAnim.key === key) return;
        dropAnim.busy = true;
        dropAnim.key = key;
        try {
            if (dropAnim.raf) { cancelAnimationFrame(dropAnim.raf); dropAnim.raf = 0; }
            if (dropAnim.y !== 0) { dropAnim.y = 0; dropAnim.to = 0; dropAnim.tf.localPosition = new BS.Vector3(0, 0, 0); }
            const moves = [];
            tiles.forEach(tile => {
                const shouldDrop = tile.colorIdx !== gameState.targetColorIndex;
                if (tile.inDropGroup !== shouldDrop) {
                    tile.inDropGroup = shouldDrop;
                    moves.push(tile.obj.SetParent(shouldDrop ? dropAnim.group : dropAnim.stand, false));
                }
            });
            await Promise.all(moves);
            if (gameState.status === "DROPPED") animateDropGroup(DROP_DEPTH, true);
        } finally {
            dropAnim.busy = false;
        }
    }

    function updateVisuals() {
        tiles.forEach((tile, index) => {
            const colorIdx = Math.floor(seededRandom(gameState.seed + index) * COLORS.length);
            if (tile.colorIdx !== colorIdx) {
                tile.colorIdx = colorIdx;
                tile.mat.color = COLORS[colorIdx].vec;
            }
        });

        if (gameState.status === "DROPPED") startDrop();
        else if (gameState.status !== "WINNER") animateDropGroup(0, false);
    }

    function updateScoreboard() {
        if (!uiElements.leaderboardContent || !uiElements.leaderboardPageInfo) return;
        const state = scene.spaceState.public;
        const players = [];
        Object.keys(state).forEach(key => {
            if (key.startsWith(USER_DATA_KEY_PREFIX)) { try { players.push(JSON.parse(state[key])); } catch (e) {} }
        });

        let sorted = [];
        let formatter = null;
        let title = "";

        if (uiState.leaderboardTab === 'falls') {
            title = "MOST FALLS";
            sorted = [...players].sort((a, b) => b.falls - a.falls);
            formatter = p => p.falls;
        } else if (uiState.leaderboardTab === 'normal') {
            title = `NORMAL SURVIVAL (${uiState.leaderboardSizeFilter === 'small' ? '12x12' : '8x8'})`;
            if (uiState.leaderboardSizeFilter === 'small') {
                sorted = [...players].filter(p => p.bestNormalSmall > 0).sort((a, b) => b.bestNormalSmall - a.bestNormalSmall);
                formatter = p => (p.bestNormalSmall / 1000).toFixed(1) + "s";
            } else {
                sorted = [...players].filter(p => p.bestNormal > 0).sort((a, b) => b.bestNormal - a.bestNormal);
                formatter = p => (p.bestNormal / 1000).toFixed(1) + "s";
            }
        } else if (uiState.leaderboardTab === 'hard') {
            title = `HARD SURVIVAL (${uiState.leaderboardSizeFilter === 'small' ? '12x12' : '8x8'})`;
            if (uiState.leaderboardSizeFilter === 'small') {
                sorted = [...players].filter(p => p.bestHardSmall > 0).sort((a, b) => b.bestHardSmall - a.bestHardSmall);
                formatter = p => (p.bestHardSmall / 1000).toFixed(1) + "s";
            } else {
                sorted = [...players].filter(p => p.bestHard > 0).sort((a, b) => b.bestHard - a.bestHard);
                formatter = p => (p.bestHard / 1000).toFixed(1) + "s";
            }
        }

        const totalPages = Math.max(1, Math.ceil(sorted.length / uiState.playersPerPage));
        // Clamp page if it went out of bounds (e.g. from tab switch)
        if (uiState.leaderboardPage >= totalPages) {
            uiState.leaderboardPage = totalPages - 1;
        }

        const startIndex = uiState.leaderboardPage * uiState.playersPerPage;
        const pageData = sorted.slice(startIndex, startIndex + uiState.playersPerPage);

        let str = "";
        if (pageData.length === 0) {
            str = "No records yet!";
        } else {
            pageData.forEach((p, i) => {
                const rank = startIndex + i + 1;
                str += `${rank}. ${p.name}: ${formatter(p)}\n`;
            });
        }

        uiElements.leaderboardContent.text = str;
        uiElements.leaderboardPageInfo.text = `Page ${uiState.leaderboardPage + 1} of ${totalPages}`;
    }

    // Freeze the current run's time. Called when the local player leaves the arena, and when the
    // game ends while they are still standing (the winner), so a later timer reset can't zero it.
    function captureSurvival() {
        if (gameStartTime > 0) {
            pendingSurvival = { time: Date.now() - gameStartTime, hard: gameModeAtStart, grid: gameGridModeAtStart, at: Date.now(), start: gameStartTime, game: gameState.gameId };
            gameStartTime = 0;
        }
    }

    function updateUserStats(survivalTime, modeAtStart, gridModeAtStart, countFall) {
        console.log(`DROP GAME: Updating stats. SurvivalTime: ${survivalTime}, ModeAtStart: ${modeAtStart}`);
        const uid = scene.localUser.uid;
        const key = USER_DATA_KEY_PREFIX + uid;
        let stats = { uid: uid, name: scene.localUser.name.replace(/<[^>]*>/g, ''), falls: 0, bestNormal: 0, bestHard: 0, bestNormalSmall: 0, bestHardSmall: 0 };
        const raw = scene.spaceState.public[key];
        if (raw) { 
            try { 
                const parsed = JSON.parse(raw);
                stats = { ...stats, ...parsed };
            } catch (e) {} 
        }
        if (countFall) stats.falls++;
        stats.name = scene.localUser.name.replace(/<[^>]*>/g, '');
        if (survivalTime > 0) {
            const isSmall = gridModeAtStart === 'small';
            if (modeAtStart) { 
                if (isSmall) { if (survivalTime > stats.bestHardSmall) stats.bestHardSmall = survivalTime; }
                else { if (survivalTime > stats.bestHard) stats.bestHard = survivalTime; }
            } else { 
                if (isSmall) { if (survivalTime > stats.bestNormalSmall) stats.bestNormalSmall = survivalTime; }
                else { if (survivalTime > stats.bestNormal) stats.bestNormal = survivalTime; }
            }
        }
        console.log(`DROP GAME: Saving stats for ${stats.name}:`, stats);
        scene.SetPublicSpaceProps({ [key]: JSON.stringify(stats) });
    }

    let lastTick = 0;
    let lastDisplay = { text: null, color: null, visible: null };
    let lastHostText = null;
    function setHostText(t) {
        if (t !== lastHostText) { lastHostText = t; uiElements.hostDisplay.text = t; }
    }
    function update() {
        const now = Date.now();

        if (gameState.hostStealStartTime > 0 && gameState.hostStealRequesterUid === scene.localUser?.uid) {
            // Timed on this device's steady clock from when it asked (or, after a reload, from when it saw the
            // request), so a clock change or a lost internet time can't end or stretch it.
            const mine = myStealStart.ts === gameState.hostStealStartTime;
            const stealAge = mine ? steadyNow() - myStealStart.at : ageOf(gameState.hostStealStartTime);
            if (stealAge >= TIMINGS.HOST_STEAL_DURATION) {
                updateState({ currentHostUid: scene.localUser.uid, hostStealStartTime: 0, hostStealRequesterUid: null });
            }
        }

        // Survival timer logic
        const isGameFlowing = gameState.status === "SHOWING" || gameState.status === "DROPPED" || (gameState.status === "RESETTING" && gameState.round > 0);

        // Nobody present is the host (e.g. everyone left during a game and someone came back later): the
        // first player in the list takes over, or the game would stay stuck.
        const present = Object.keys(scene.users || {}).sort();
        if (canAct() && present.length && present[0] === scene.localUser?.uid && (gameState.currentHostUid || isGameFlowing) && !scene.users[gameState.currentHostUid]) {
            console.log("DROP GAME: the host is gone, taking over");
            updateState({ currentHostUid: present[0], hostStealStartTime: 0, hostStealRequesterUid: null });
        }

        if (isLocalInArena && isGameFlowing) {
            if (gameStartTime === 0 && isInGame() && !(pendingSurvival && pendingSurvival.game === gameState.gameId)) {
                console.log("DROP GAME: Starting survival timer");
                gameStartTime = now;
                gameModeAtStart = gameState.hardMode;
                gameGridModeAtStart = gameState.gridMode;
            }
        } else if (!isGameFlowing || (gameState.status === "LOBBY" && gameStartTime !== 0)) {
            // The game ended while we were still standing (we won, or the host reset): keep the time.
            if (gameStartTime !== 0) {
                console.log(`DROP GAME: Game stopped while standing, saving survival time`);
                captureSurvival();
                const run = pendingSurvival;
                pendingSurvival = null;
                if (isLocalInArena && run) updateUserStats(run.time, run.hard, run.grid, false);
            }
        }

        const remaining = Math.max(0, Math.ceil(msLeft() / 1000));
        let displayStr = "";
        let colorVisible = false;
        let colorVec = new BS.Vector4(1, 1, 1, 1);

        if (gameState.status === "SHOWING") {
            displayStr = remaining.toString();
            colorVisible = true;
            colorVec = COLORS[gameState.targetColorIndex].vec;
            if (!isMuted && remaining <= 3 && remaining > 0 && remaining !== lastTick) {
                audio.tick.PlayOneShotFromUrl("https://audiofiles.firer.at/mp3/Tick.mp3");
                lastTick = remaining;
            }
        } else if (gameState.status === "LOBBY") displayStr = "DROP GAME";
        else if (gameState.status === "COUNTDOWN") displayStr = `STARTING\n${remaining}`;
        else if (gameState.status === "DROPPED") displayStr = "!!!";
        else if (gameState.status === "WINNER") {
            const winnerUser = scene.users[gameState.winnerUid];
            const name = winnerUser ? winnerUser.name.replace(/<[^>]*>/g, '') : "SOMEONE";
            displayStr = `WINNER\n${name}`;
        }
        else displayStr = "WAIT";

        const colorKey = colorVisible ? gameState.targetColorIndex : -1;
        if (displayStr !== lastDisplay.text) ui.displays.forEach(d => { d.text.text = displayStr; });
        if (colorKey !== lastDisplay.color && colorVisible) ui.displays.forEach(d => { d.mat.color = colorVec; });
        if (colorVisible !== lastDisplay.visible) ui.displays.forEach(d => d.cube.SetActive(colorVisible));
        lastDisplay = { text: displayStr, color: colorVisible ? colorKey : lastDisplay.color, visible: colorVisible };

        if (uiElements.hostDisplay) {
            const hostUser = scene.users[gameState.currentHostUid];
            const requester = scene.users[gameState.hostStealRequesterUid];
            if (gameState.hostStealStartTime > 0 && requester) {
                // The requester's own deadline (internet time, when both have it), so this shows when it really ends.
                const stealAge = netTrusted('hostStealStartTime') ? netNow() - gameState.hostStealStartTime : ageOf(gameState.hostStealStartTime);
                const remainingHost = Math.max(0, Math.ceil((TIMINGS.HOST_STEAL_DURATION - stealAge) / 1000));
                setHostText(`<color=#ff0000>STEALING HOST: ${remainingHost}s</color>\n(Requested by: ${cleanName(requester.name)})`);
            } else {
                setHostText(hostUser ? `CURRENT HOST: ${cleanName(hostUser.name)}` : "NO HOST ASSIGNED");
            }
        }

        // The host may have changed
        updateHostPanel();

        watchLocalPlayer(steadyNow()); // its timers are all on the steady clock
        updatePadLabels(now);
        if (isHost() && canAct()) { pruneActivePlayers(); driveHostLogic(now); }
    }

    function driveHostLogic(now) {
        if (msLeft() > 0) return;

        // Prevent update spam by acting as a transaction lock if the host has poor internet
        if (now - lastHostActionTime < 1000) return;
        lastHostActionTime = now;

        if (gameState.status === "COUNTDOWN") {
            const players = joiners();
            if (players.length === 0) updateState({ status: "LOBBY", activePlayersList: [] });
            else updateState({
                status: "RESETTING",
                round: 0,
                endTime: netNow() + TIMINGS.FIRST_ROUND * 1000,
                activePlayersList: players,
                initialPlayersCount: players.length,
                seed: Math.floor(Math.random() * 999999), // a different board every game
                gameId: now,
                winnerUid: null
            });
        }
        else if (gameState.status === "SHOWING") updateState({ status: "DROPPED", endTime: netNow() + (TIMINGS.DROPPED * 1000) });
        else if (gameState.status === "DROPPED") {
            const nextSeed = gameState.hardMode ? Math.floor(Math.random() * 999999) : gameState.seed;
            updateState({ status: "RESETTING", seed: nextSeed, endTime: netNow() + (TIMINGS.RESETTING * 1000) });
        } else if (gameState.status === "RESETTING") startNextRound(gameState.round + 1, gameState.seed);
        else if (gameState.status === "WINNER") updateState({ status: "LOBBY", round: 0, winnerUid: null, activePlayersList: [] });
    }

    function startNextRound(roundNum, seed) {
        const speedScale = gameState.hardMode ? 0.6 : 0.35;
        const duration = Math.max(1.8, gameState.initialCountdown - ((roundNum - 1) * speedScale));

        // Calculate available colors on the board for this seed
        const availableColors = new Set();
        for (let i = 0; i < GRID_SIZE * GRID_SIZE; i++) {
            availableColors.add(Math.floor(seededRandom(seed + i) * COLORS.length));
        }
        const colorsList = Array.from(availableColors);

        // Pick one of the available colors
        const targetColorIndex = colorsList.length > 0
            ? colorsList[Math.floor(Math.random() * colorsList.length)]
            : Math.floor(Math.random() * COLORS.length);

        updateState({ status: "SHOWING", round: roundNum, seed: seed, targetColorIndex: targetColorIndex, endTime: netNow() + (duration * 1000) });
    }

    // --- Shared internet time ---
    // Players' clocks can be minutes apart, so times saved in the game (a turn's start, a deadline) can't be
    // compared with this device's clock directly. When the game loads it asks the internet for the time
    // (firer.at first, then public time servers) and netNow() is that time, kept running on a steady clock
    // (performance.now, which changing the device's clock doesn't move). If no source answers, netNow() is
    // this device's own clock and NET_TIME.synced stays false. A time saved in the game counts as internet
    // time only if it was saved with a matching internet-time copy beside it; anything else is timed from when this device first saw
    // it, as before. Every minute the steady clock is checked against the device's clock: if they have
    // drifted apart (the clock was changed, or the device slept), the time is asked for again, and until it
    // answers the game falls back to the device's clock. One check is shared by every FireRat game on the page.
    const NET_TIME = (() => {
        const w = typeof window !== 'undefined' ? window : {};
        if (w.__firerNetTime4) return w.__firerNetTime4;
        const mono = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
        const clock = { synced: false, source: 'device', base: null, offset: 0, mono };
        const listeners = new Set();
        clock.onChange = fn => { listeners.add(fn); };
        const changed = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };
        w.__firerNetTime4 = clock;
        clock.now = () => clock.synced && clock.base ? clock.base.net + (mono() - clock.base.mono) : Date.now();
        // Asks one source; returns the internet time at the steady-clock moment the answer arrived (half the
        // round trip after the server read its clock).
        const ask = async (url, read) => {
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
            try {
                const m0 = mono();
                const res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const server = await read(res);
                const m1 = mono();
                if (!Number.isFinite(server)) throw new Error('no time in the answer');
                return { net: server + (m1 - m0) / 2, mono: m1, wall: Date.now() };
            } finally { if (timer) clearTimeout(timer); }
        };
        const SOURCES = [
            // firer.at (GitHub Pages): its Date header, which a game can only read if the site lets other sites
            // see it (Access-Control-Expose-Headers: Date). It doesn't yet, so this is skipped quickly for now.
            ['firer.at', 'https://firer.at/', async r => { const d = r.headers.get('date'); return d ? Date.parse(d) + 500 : NaN; }], // whole seconds: +0.5 s on average
            // Public time servers that any website may ask (no key).
            ['timeapi.io', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }],
            ['utctime.app', 'https://utctime.app/api/now', async r => { const j = await r.json(); return Number(j.unix_ms); }],
            ['timezone.io', 'https://worldtime.timezone.io/api/timezone/Etc/UTC', async r => { const j = await r.json(); return Date.parse(j.utc_datetime); }],
            ['timeapi.io (again)', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }]
        ];
        const calibrate = async () => {
            if (typeof fetch !== 'function') return false;
            for (const [name, url, read] of SOURCES) {
                try {
                    const base = await ask(url, read);
                    if (Math.abs(base.net - base.wall) > 30 * 24 * 3600 * 1000) throw new Error('implausible time');
                    clock.base = base;
                    clock.offset = base.net - base.wall;
                    clock.synced = true;
                    clock.source = name;
                    console.log(`Internet time from ${name}: this device's clock is ${Math.round(-clock.offset)} ms off`);
                    return true;
                } catch (e) { console.warn(`Internet time from ${name} failed:`, e && e.message ? e.message : e); }
            }
            console.warn("No internet time: using this device's clock");
            return false;
        };
        let checking = true; // one lookup at a time, the first one included
        let failures = 0;
        const lookup = async () => {
            checking = true;
            const was = clock.synced;
            let ok = false;
            try { ok = await calibrate(); } finally { checking = false; }
            if (ok) failures = 0;
            else {
                clock.synced = false; // the old answer (if any) is dropped only now
                // Asked again after 1, 2, 4... minutes, at most every 10, by a timer of its own.
                failures++;
                setTimeout(() => { if (!checking && !clock.synced) lookup(); }, Math.min(600000, 60000 * 2 ** (failures - 1)));
            }
            if (was || clock.synced) changed();
            return ok;
        };
        clock.ready = lookup().then(ok => { if (!ok) changed(); return ok; });
        // While it has the time, every minute: has the device's clock drifted from the steady clock?
        setInterval(() => {
            if (checking || !clock.synced) return;
            const drift = Date.now() - (clock.base.wall + (mono() - clock.base.mono));
            if (Math.abs(drift) >= 2000) lookup();
        }, 60000);
        return clock;
    })();
    // This device's steady clock (ms), for timing things locally: changing the device's clock doesn't move it.
    const steadyNow = () => NET_TIME.mono();
    const netNow = () => Math.round(NET_TIME.now());

    // --- Times from other players ---
    // endTime comes from the host's clock, and players' clocks can be seconds or minutes apart, which in
    // a reaction game decides who survives. So the time left in a phase is counted on this device's
    // clock from when it first saw that phase: phaseMs minus the time since then.
    const firstSeen = new Map();
    function ageOf(ts) {
        if (!firstSeen.has(ts)) firstSeen.set(ts, steadyNow());
        return steadyNow() - firstSeen.get(ts);
    }
    // Starts the phase's age the moment this device publishes or receives it (not when something next
    // asks how long is left), so a paused update loop doesn't restart an expired countdown.
    function notePhase() {
        if (typeof gameState.phaseMs === 'number') ageOf(gameState.phaseId || gameState.endTime);
    }
    // True when a saved time (endTime, hostStealStartTime) was saved as internet time, which its copy under
    // the same name plus "Net" says, and this device has it too: then everyone times a phase to the same
    // moment the host does (its endTime), whenever the state reached them.
    function netTrusted(key = 'endTime') {
        const t = gameState[key];
        return NET_TIME.synced && typeof t === 'number' && t > 0 && gameState[key + 'Net'] === t;
    }
    let myStealStart = { ts: 0, at: 0 }; // the host steal this device asked for
    function msLeft() {
        if (netTrusted() && typeof gameState.endTime === 'number') return gameState.endTime - netNow();
        if (typeof gameState.phaseMs !== 'number') return gameState.endTime - Date.now(); // saved by an older version
        return gameState.phaseMs - ageOf(gameState.phaseId || gameState.endTime); // phaseId: new for every phase
    }

    function updateState(patch) {
        // Every phase end also goes out as a length (phaseMs), so other players can time it on their
        // own clocks (see msLeft).
        if (patch.endTime !== undefined) {
            patch.phaseMs = Math.max(0, patch.endTime - netNow());
            // Its own id, so two phases with the same endTime are timed apart, and other updates (which
            // keep the id) don't restart the timer.
            patch.phaseId = Math.random().toString(36).slice(2, 10);
        }
        // A copy of each time it sets, when that is internet time (see netTrusted).
        for (const key of ['endTime', 'hostStealStartTime']) {
            if (patch[key] !== undefined) patch[key + 'Net'] = NET_TIME.synced && patch[key] > 0 ? patch[key] : null;
        }
        Object.assign(gameState, patch);
        notePhase();
        scene.SetPublicSpaceProps({ [STATE_KEY]: JSON.stringify(gameState) });
        updateHostPanel();
    }

    function removePlayerFromActive(uid) {
        removePlayersFromActive([uid]);
    }

    function removePlayersFromActive(uids) {
        // Also drop anyone already known to be out (an out report seen, or gone from the space), so a
        // winner is only declared from the players really left.
        if (gameRunning()) {
            const p = pub();
            const out = (gameState.activePlayersList || []).filter(uid => !scene.users[uid] || p[OUT_KEY_PREFIX + uid] === String(gameState.gameId));
            uids = [...new Set([...uids, ...out])];
        }
        if (!gameState.activePlayersList || !uids.some(uid => gameState.activePlayersList.includes(uid))) return;
        const newList = gameState.activePlayersList.filter(id => !uids.includes(id));
        
        let patch = { activePlayersList: newList };

        if (gameState.status !== "LOBBY" && gameState.status !== "WINNER") {
            if (newList.length === 1 && gameState.initialPlayersCount > 1) {
                patch.status = "WINNER";
                patch.winnerUid = newList[0];
                patch.endTime = netNow() + 5000;
            } else if (newList.length === 0) {
                patch.status = "LOBBY";
                patch.round = 0;
            }
        }
        updateState(patch);
    }

    async function createPerformantAnimatedSkybox() {
        const scene = BS.BanterScene.GetInstance();
        
        const skyboxRoot = await new BS.GameObject({ name: "AnimatedSkybox" }).Async();
        const rootTransform = await skyboxRoot.AddComponent(new BS.Transform());
        // --- Outer Sphere (Solid Background) ---
        const outerSphere = await new BS.GameObject({ name: "OuterSky", parent: skyboxRoot}).Async();
        await outerSphere.AddComponent(new BS.BanterSphere({ radius: 300}));
        await outerSphere.AddComponent(new BS.BanterInvertedMesh());
        await outerSphere.AddComponent(new BS.BanterMaterial({
            shaderName: "Unlit/Diffuse", 
            texture: "https://drop.firer.at/Assets/skybox-4k-zc.jpg", 
            color: new BS.Vector4(1, 1, 1, 1),
            side: BS.MaterialSide.Front
        }));
        const outerTransform = await outerSphere.AddComponent(new BS.Transform());
        // --- The Animation Loop ---
        let outerRotY = 0;
        
        let lastSkyTime = performance.now();
        function animate() {
            requestAnimationFrame(animate);
            const nowMs = performance.now();
            if (nowMs - lastSkyTime < 50) return;
            const frames = (nowMs - lastSkyTime) / (1000 / 90);   // same speed as before at 90 fps
            lastSkyTime = nowMs;
            outerRotY += 0.001 * frames;
            
            // Wrap angles to prevent floating point imprecision over hours
            if (outerRotY >= 360) outerRotY -= 360;
            // Apply rotations
            outerTransform.localEulerAngles = new BS.Vector3(0, outerRotY, 0);
        }
        // Start the loop
        animate();
    }

    if (window.BS) init();
    else window.addEventListener("bs-loaded", init);
})();
