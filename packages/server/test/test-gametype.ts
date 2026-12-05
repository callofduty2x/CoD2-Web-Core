import { ENTITYNUM_WORLD, Team } from '@cod2-web/net';
import { takeAllWeapons } from '../src/builtins/player.js';
import { placeSpawnpoint, stopShellShock } from '../src/builtins/entity.js';
import { obituary } from '../src/builtins/level.js';
import { clientSpawn, DAMAGE_NO_KNOCKBACK, damageEntity, FL_DEMI_GODMODE, finishPlayerDamage } from '../src/client.js';
import { SessionState, type GEntity, type Vec3 } from '../src/entity.js';
import type { Game } from '../src/game.js';
import { testClientTeam, type Gametype, type PlayerDamage, type PlayerKilled } from '../src/gametype.js';
import { registerGametype } from '../src/gametypes/index.js';
import { hitLocationIndex } from '../src/weapons.js';

/** The tests' gametype (`g_gametype test`, the default of `startServer`). */
export const TEST_GAMETYPE = 'test';

type TestTeam = 'allies' | 'axis';

/** The spawn points a player takes. */
const SPAWN_POINTS = ['mp_sd_spawn_attacker', 'mp_sd_spawn_defender', 'mp_tdm_spawn', 'mp_dm_spawn'];

/**
 * The unit tests' gametype, written with the server's functions (the ones behind the builtins) as a TypeScript gametype
 * does (`registerGametype`): no scripts, so the tests need no gametype files. Every weapon of the folder is registered
 * and precached; a client begins as a free spectator at the intermission point; the stock gametypes' damage callback
 * (spectators take none, god mode keeps the health) and a death with the obituary and a corpse. Its client commands
 * (`test <command>`) put a client on a team and in play:
 * - `team allies|axis`, `state player|spectator`: the team (a player spawns again), play on a spawn point or spectate
 * - `refill`: full health, no weapons; `god [0|1]`; `damage <n>`: a hit of the world from a random side
 */
export class TestGametype implements Gametype {
    readonly name = TEST_GAMETYPE;
    private readonly players = new Map<number, { team: TestTeam; god: boolean }>();

    constructor(private readonly game: Game) {}

    async load(): Promise<void> {}

    main(): void {}

    startGameType(): void {
        const game = this.game;
        for (const path of game.fs.list('weapons/mp/')) {
            const name = path.slice('weapons/mp/'.length);
            if (game.weapons.register(name)) {
                game.precachedItems.add(name);
            }
        }
        for (const e of game.entities) {
            if (e.inuse && SPAWN_POINTS.includes(e.classname)) {
                placeSpawnpoint(game, e);
            }
        }
    }

    playerConnect(e: GEntity): void {
        this.players.set(e.number, { team: 'allies', god: false });
        e.client!.pers.set('team', 'spectator');
        // The player's script object, as a GSC gametype's connect callback has it (`self`): the code's notifies reach it
        this.game.entityObject(e);
    }

    playerBegin(e: GEntity): void {
        this.spawnSpectator(e);
    }

    playerDisconnect(e: GEntity): void {
        this.players.delete(e.number);
    }

    addTestClient(connect: () => GEntity | null, join: boolean): GEntity | null {
        const e = connect();
        if (e && join) {
            this.player(e).team = testClientTeam(e);
            this.spawnPlayer(e);
        }
        return e;
    }

    playerDamage(e: GEntity, d: PlayerDamage): void {
        const game = this.game;
        if (e.client!.sessionTeam === Team.TEAM_SPECTATOR) {
            return;
        }
        const world = game.entities[ENTITYNUM_WORLD];
        const god = this.player(e).god;
        const health = e.health;
        if (god) {
            e.flags |= FL_DEMI_GODMODE;
        }
        finishPlayerDamage(game, e, d.inflictor ?? world, d.attacker ?? world, Math.max(1, d.damage), d.dir ? d.dFlags : d.dFlags | DAMAGE_NO_KNOCKBACK,
            d.mod, d.weapon, d.point, d.dir, Math.max(0, hitLocationIndex(d.hitLoc)), d.timeOffset);
        if (god) {
            e.flags &= ~FL_DEMI_GODMODE;
            e.health = health;
        }
    }

    playerKilled(e: GEntity, k: PlayerKilled): void {
        const game = this.game;
        const client = e.client!;
        if (client.sessionTeam === Team.TEAM_SPECTATOR) {
            return;
        }
        obituary(game, e, k.attacker, k.weapon, k.hitLoc === 'head' && k.mod !== 'MOD_MELEE' ? 'MOD_HEAD_SHOT' : k.mod);
        client.sessionState = SessionState.Dead;
        client.deaths++;
        if (k.attacker?.client && k.attacker !== e) {
            k.attacker.client.score++;
        }
        game.clonePlayer(e, k.deathAnimDuration);
    }

    clientCommand(e: GEntity, args: string[]): boolean {
        if (args[0]?.toLowerCase() !== TEST_GAMETYPE) {
            return false;
        }
        const game = this.game;
        const p = this.player(e);
        const client = e.client!;
        const [command = '', a1 = ''] = args.slice(1).map((s) => s.toLowerCase());
        switch (command) {
            case 'state':
                if (a1 === 'player') {
                    this.spawnPlayer(e);
                } else if (a1 === 'spectator') {
                    this.spawnSpectator(e);
                }
                break;
            case 'team':
                if (a1 === 'allies' || a1 === 'axis') {
                    p.team = a1;
                    if (client.sessionState !== SessionState.Spectator) {
                        this.spawnPlayer(e);
                    }
                }
                break;
            case 'refill':
                if (client.sessionState === SessionState.Playing) {
                    e.health = client.maxHealth;
                    takeAllWeapons(game, e);
                }
                break;
            case 'god':
                p.god = a1 === '' ? !p.god : a1 !== '0';
                break;
            case 'damage': {
                const yaw = Math.random() * 2 * Math.PI;
                const world = game.entities[ENTITYNUM_WORLD];
                damageEntity(game, e, world, world, [Math.cos(yaw), Math.sin(yaw), 0], null, Math.max(1, Math.trunc(Number(a1)) || 25), 0, 'MOD_UNKNOWN', 'none', 0);
                break;
            }
        }
        return true;
    }

    private player(e: GEntity): { team: TestTeam; god: boolean } {
        let p = this.players.get(e.number);
        if (!p) {
            this.playerConnect(e);
            p = this.players.get(e.number)!;
        }
        return p;
    }

    private setSession(e: GEntity, team: Team, state: SessionState, persTeam: string): void {
        const client = e.client!;
        stopShellShock(e);
        client.sessionTeam = team;
        client.sessionState = state;
        client.forceSpectatorClient = -1;
        client.archiveTime = 0;
        client.psOffsetTime = 0;
        client.pers.set('team', persTeam);
    }

    private spawnSpectator(e: GEntity): void {
        const game = this.game;
        this.setSession(e, Team.TEAM_SPECTATOR, SessionState.Spectator, 'spectator');
        const spot = game.entities.find((s) => s.inuse && s.classname === 'mp_global_intermission');
        clientSpawn(game, e, spot ? [...spot.origin] : [0, 0, 0], spot ? [...spot.angles] : [0, 0, 0]);
    }

    private spawnPlayer(e: GEntity): void {
        const game = this.game;
        const client = e.client!;
        const team = this.player(e).team;
        this.setSession(e, team === 'allies' ? Team.TEAM_ALLIES : Team.TEAM_AXIS, SessionState.Playing, team);
        client.statusIcon = '';
        client.maxHealth = 100;
        e.health = client.maxHealth;
        const spawn = game.entities.find((s) => s.inuse && SPAWN_POINTS.includes(s.classname));
        const origin: Vec3 = spawn ? [...spawn.origin] : [0, 0, 0];
        const angles: Vec3 = spawn ? [...spawn.angles] : [0, 0, 0];
        clientSpawn(game, e, origin, angles);
        e.attachments = [];
        takeAllWeapons(game, e);
    }
}

registerGametype(TEST_GAMETYPE, (game) => new TestGametype(game));
