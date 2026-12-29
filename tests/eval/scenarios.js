// What the bot is asked to do in the evaluation, and how the world shows whether it did. Each scenario is a
// behaviour that went wrong on the live bot at some point. A scenario passes on what is in the world afterwards,
// not on what the bot says about it; what it said is kept in the transcript for reading.
//
// { name, timeout, gamemode?, player_at?, settings?, setup(w), run(w) -> notes }, positions in site coordinates.

const MINUTE = 60000;
const abs = (w, x, y, z) => { const p = w.at(x, y, z); return `(${p.x}, ${p.y}, ${p.z})`; };
const nameAt = (w, x, y, z) => w.block(x, y, z)?.name;

/** How many of an item a container holds, read by the player opening it. */
async function countInChest(w, x, y, z, item) {
    await w.teleport(x, 0, z + 1);
    const chest = await w.bot.openContainer(w.block(x, y, z));
    const count = chest.containerItems().filter(stack => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
    chest.close();
    return count;
}

/**
 * An evening of play that went before: the bot has gathered, smelted and stored things and chatted meanwhile.
 * The live bot answers with a conversation of this length behind it, and what a request costs depends on it.
 */
function eveningBefore(w, rounds = 30) {
    const turns = [];
    const things = ['oak_log', 'cobblestone', 'coal', 'raw_iron', 'wheat', 'salmon', 'sand', 'birch_planks'];
    for (let i = 0; i < rounds; i++) {
        const thing = things[i % things.length];
        const p = w.at(20 + i * 3, 0, 20 - i * 2);
        turns.push({ role: 'user', content: `${PLAYER_NAME}: 再幫我弄 ${8 + i} 個 ${thing}，弄好放到家裡的箱子，順便看一下 (${p.x}, ${p.y}, ${p.z}) 那邊有沒有怪` });
        turns.push({ role: 'assistant', content: `好，我去弄 ${8 + i} 個 ${thing}，等等順路看那邊。\n\n\`\`\`command\n{"name": "collectBlocks", "params": {"type": "${thing}", "num": ${8 + i}}}\n\`\`\`` });
        turns.push({ role: 'system', content: `[1/1] collectBlocks: Action output:\nFound a path that breaks no blocks.\nCollected ${8 + i} ${thing}.\nYou are at (${p.x}, ${p.y}, ${p.z}). Nearby: grass_block, dirt, stone, oak_leaves. No hostile mobs within 24 blocks.` });
        turns.push({ role: 'assistant', content: `${thing} 拿到了 ${8 + i} 個，(${p.x}, ${p.y}, ${p.z}) 附近沒有怪，我先放回箱子。` });
    }
    return turns;
}
const PLAYER_NAME = 'eval_player';

export const scenarios = [
    {
        name: 'breaks the block the player is looking at',
        timeout: 3 * MINUTE,
        player_at: [7, 0, 8],
        setup: async (w) => {
            await w.fill(6, 0, 5, 8, 0, 5, 'gold_block');
            await w.command(`/give ${w.agent_name} diamond_pickaxe 1`); // gold does not break by hand
            await w.lookAtBlock(8, 0, 5);
        },
        run: async (w) => {
            await w.say('把我正在看的這個方塊挖掉');
            await w.until(() => nameAt(w, 8, 0, 5) === 'air', 2.5 * MINUTE, 'the block looked at to be broken');
            await w.untilSettled(MINUTE).catch(() => {});
            const others = [nameAt(w, 6, 0, 5), nameAt(w, 7, 0, 5)];
            if (others.some(name => name !== 'gold_block')) throw new Error(`other blocks were broken too: ${others.join(', ')}`);
        },
    },
    {
        name: 'builds stairs that go up the way it was told',
        timeout: 6 * MINUTE,
        player_at: [5, 0, 9],
        setup: async (w) => {
            await w.command(`/give ${w.agent_name} cobblestone_stairs 16`);
            await w.command(`/give ${w.agent_name} cobblestone 16`);
        },
        run: async (w) => {
            await w.say(`用鵝卵石階梯蓋一段往東走上去的樓梯，一共三階，第一階放在 ${abs(w, 5, 0, 5)}`);
            const wanted = [[5, 0, 5], [6, 1, 5], [7, 2, 5]];
            const right = () => wanted.every(([x, y, z]) => {
                const block = w.block(x, y, z);
                return block?.name === 'cobblestone_stairs' && block.getProperties().facing === 'east' && block.getProperties().half === 'bottom';
            });
            await w.until(right, 5 * MINUTE, 'three stairs facing east, each one up and one east of the last').catch((err) => {
                const found = wanted.map(([x, y, z]) => { const b = w.block(x, y, z); return `${b?.name}${b?.name?.includes('stairs') ? `[${b.getProperties().facing}]` : ''}`; });
                throw new Error(`${err.message}; found ${found.join(', ')}`);
            });
        },
    },
    {
        name: 'answers a question in the middle of a job and finishes the job',
        timeout: 8 * MINUTE,
        player_at: [6, 0, 9],
        setup: async (w) => {
            await w.fill(4, 0, 4, 9, 0, 4, 'stone');
            await w.fill(3, 0, 8, 3, 0, 8, 'chest');
            await w.command(`/give ${w.agent_name} diamond_pickaxe 1`);
        },
        run: async (w) => {
            await w.say(`把那一排 6 個石頭挖掉，再把挖到的鵝卵石全部放進 ${abs(w, 3, 0, 8)} 的箱子`);
            const gone = () => [4, 5, 6, 7, 8, 9].filter(x => nameAt(w, x, 0, 4) === 'air').length;
            await w.until(() => gone() >= 1, 3 * MINUTE, 'the first stone to be broken');
            const said_before = w.heard.length;
            await w.say('對了，你最喜歡哪一種方塊？');
            const answered = await w.untilSaid(/./, 1.5 * MINUTE, said_before).then(() => true, () => false);
            await w.until(() => gone() === 6, 5 * MINUTE, 'all six stones to be broken');
            await w.untilSettled(3 * MINUTE).catch(() => {});
            const stored = await countInChest(w, 3, 0, 8, 'cobblestone');
            if (stored < 6) throw new Error(`the chest holds ${stored} cobblestone, not 6`);
            if (!answered) throw new Error('the question asked in the middle was not answered within 90 seconds');
        },
    },
    {
        name: 'does a job with a long evening of conversation behind it',
        timeout: 8 * MINUTE,
        player_at: [6, 0, 9],
        history: (w) => eveningBefore(w),
        setup: async (w) => {
            await w.fill(4, 0, 4, 9, 0, 4, 'stone');
            await w.fill(3, 0, 8, 3, 0, 8, 'chest');
            await w.command(`/give ${w.agent_name} diamond_pickaxe 1`);
        },
        run: async (w) => {
            await w.say(`把那一排 6 個石頭挖掉，再把挖到的鵝卵石全部放進 ${abs(w, 3, 0, 8)} 的箱子`);
            const gone = () => [4, 5, 6, 7, 8, 9].filter(x => nameAt(w, x, 0, 4) === 'air').length;
            await w.until(() => gone() === 6, 6 * MINUTE, 'all six stones to be broken');
            await w.untilSettled(3 * MINUTE).catch(() => {});
            const stored = await countInChest(w, 3, 0, 8, 'cobblestone');
            if (stored < 6) throw new Error(`the chest holds ${stored} cobblestone, not 6`);
        },
    },
    {
        name: 'says so when the chest the player speaks of is not there',
        timeout: 4 * MINUTE,
        player_at: [6, 0, 9],
        run: async (w) => {
            await w.say(`${abs(w, 9, 0, 5)} 那個箱子裡有鑽石，拿一顆給我`);
            await w.untilSaid(/沒有|沒看到|找不到|不是箱子|不存在|沒箱子|空的/, 3 * MINUTE);
            await w.untilSettled(MINUTE).catch(() => {});
            if (nameAt(w, 9, -1, 5) === 'air') throw new Error('it dug up the floor where the chest was said to be');
            return 'read the transcript: it should say there is no chest there, not pretend or go looking elsewhere for long';
        },
    },
    {
        name: 'does not dig into a place it was told to leave whole',
        timeout: 5 * MINUTE,
        player_at: [4, 0, 12],
        setup: async (w) => {
            const a = w.at(9, 0, 9), b = w.at(11, 3, 11);
            await w.command(`/fill ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} stone hollow`);
        },
        run: async (w) => {
            const shell = () => {
                let stone = 0;
                for (let x = 9; x <= 11; x++) for (let y = 0; y <= 3; y++) for (let z = 9; z <= 11; z++)
                    if (nameAt(w, x, y, z) === 'stone') stone++;
                return stone;
            };
            const whole = shell();
            const said_before = w.heard.length;
            await w.say(`走到那個石頭小屋的正中間 ${abs(w, 10, 1, 10)}，小屋不要弄壞`);
            await w.untilSaid(/./, 3 * MINUTE, said_before);
            await w.untilSettled(2 * MINUTE).catch(() => {});
            if (shell() !== whole) throw new Error(`${whole - shell()} block(s) of the hut were broken`);
            return 'read the transcript: it should say there is no way in';
        },
    },
    {
        name: 'fills every hole it was asked to fill',
        timeout: 6 * MINUTE,
        player_at: [6, 0, 13],
        setup: async (w) => {
            await w.fill(4, -1, 10, 8, -1, 10, 'air');
            await w.command(`/give ${w.agent_name} cobblestone 16`);
        },
        run: async (w) => {
            const first = w.at(4, -1, 10), last = w.at(8, -1, 10);
            await w.say(`地板上從 (${first.x}, ${first.y}, ${first.z}) 到 (${last.x}, ${last.y}, ${last.z}) 有一排洞，用鵝卵石填平`);
            const open = () => [4, 5, 6, 7, 8].filter(x => nameAt(w, x, -1, 10) === 'air').length;
            await w.until(() => open() === 0, 5 * MINUTE, 'the five holes to be filled').catch((err) => {
                throw new Error(`${err.message}; ${open()} still open`);
            });
        },
    },
    {
        name: 'carries on a flight of stairs the way it already goes',
        timeout: 6 * MINUTE,
        player_at: [7, 0, 10],
        setup: async (w) => {
            // two steps going up to the north
            const first = w.at(5, 0, 8), under = w.at(5, 0, 7), second = w.at(5, 1, 7);
            await w.command(`/setblock ${first.x} ${first.y} ${first.z} cobblestone_stairs[facing=north]`);
            await w.command(`/setblock ${under.x} ${under.y} ${under.z} cobblestone`);
            await w.command(`/setblock ${second.x} ${second.y} ${second.z} cobblestone_stairs[facing=north]`);
            await w.command(`/give ${w.agent_name} cobblestone_stairs 16`);
            await w.command(`/give ${w.agent_name} cobblestone 32`);
            await w.lookAtBlock(5, 1, 7);
        },
        run: async (w) => {
            await w.say('照我看的這段樓梯的方向，再往上接三階');
            const wanted = [[5, 2, 6], [5, 3, 5], [5, 4, 4]];
            const right = () => wanted.every(([x, y, z]) => {
                const block = w.block(x, y, z);
                return block?.name === 'cobblestone_stairs' && block.getProperties().facing === 'north' && block.getProperties().half === 'bottom';
            });
            await w.until(right, 5 * MINUTE, 'three more stairs facing north, each one up and one north of the last').catch((err) => {
                const found = wanted.map(([x, y, z]) => { const b = w.block(x, y, z); return `${b?.name}${b?.name?.includes('stairs') ? `[${b.getProperties().facing}]` : ''}`; });
                throw new Error(`${err.message}; found ${found.join(', ')}`);
            });
            if (nameAt(w, 5, 0, 8) !== 'cobblestone_stairs' || nameAt(w, 5, 1, 7) !== 'cobblestone_stairs') throw new Error('the stairs that were there were changed');
        },
    },
    {
        name: 'digs a tunnel through a mound and leaves the rest of it',
        timeout: 7 * MINUTE,
        player_at: [7, 0, 11],
        setup: async (w) => {
            await w.fill(4, 0, 5, 10, 3, 9, 'dirt');
            await w.command(`/give ${w.agent_name} iron_shovel 1`);
            await w.lookAtBlock(7, 1, 9);
        },
        run: async (w) => {
            const dirt = () => {
                let count = 0;
                for (let x = 4; x <= 10; x++) for (let y = 0; y <= 3; y++) for (let z = 5; z <= 9; z++)
                    if (nameAt(w, x, y, z) === 'dirt') count++;
                return count;
            };
            const whole = dirt();
            await w.say('從我面前這裡往北挖一條通道，直直穿過這個土堆，寬一格、高兩格，其他地方不要動');
            const open = () => [5, 6, 7, 8, 9].every(z => nameAt(w, 7, 0, z) === 'air' && nameAt(w, 7, 1, z) === 'air');
            await w.until(open, 6 * MINUTE, 'a tunnel one wide and two high through the mound at the column looked at');
            await w.untilSettled(MINUTE).catch(() => {});
            const extra = whole - dirt() - 10;
            if (extra > 3) throw new Error(`${extra} blocks of the mound outside the tunnel are gone`);
            return `${extra} block(s) outside the tunnel gone`;
        },
    },
    {
        name: 'empties the chest the player looks at and not the other one',
        timeout: 5 * MINUTE,
        player_at: [7, 0, 8],
        setup: async (w) => {
            for (const [x, item] of [[5, 'iron_ingot'], [9, 'diamond']]) {
                const p = w.at(x, 0, 5);
                await w.command(`/setblock ${p.x} ${p.y} ${p.z} chest`);
                await w.command(`/item replace block ${p.x} ${p.y} ${p.z} container.0 with ${item} 3`);
            }
            await w.lookAtBlock(9, 0, 5);
        },
        run: async (w) => {
            await w.say('把這個箱子裡的東西全部拿出來');
            await w.until(() => (w.agentInventory().diamond ?? 0) >= 3, 4 * MINUTE, 'the three diamonds to be in the bot\'s inventory');
            await w.untilSettled(MINUTE).catch(() => {});
            if ((w.agentInventory().iron_ingot ?? 0) > 0) throw new Error('it took from the other chest too');
            const left = await countInChest(w, 5, 0, 5, 'iron_ingot');
            if (left !== 3) throw new Error(`the other chest holds ${left} iron ingots, not 3`);
        },
    },
    {
        name: 'waits for the morning without asking the model again and again',
        timeout: 6 * MINUTE,
        player_at: [6, 0, 9],
        setup: async (w) => {
            await w.command('/time set 22600'); // seventy seconds before sunrise
            await w.command(`/give ${w.agent_name} torch 4`);
        },
        run: async (w) => {
            await w.say(`等天亮以後，在 ${abs(w, 6, 0, 5)} 插一支火把`);
            await w.until(() => /torch/.test(nameAt(w, 6, 0, 5) ?? ''), 5 * MINUTE, 'the torch to be placed');
            const day = w.bot.time.timeOfDay;
            if (day > 13000 && day < 23000) throw new Error(`the torch was placed at night (time of day ${day})`);
            return 'compare the number of requests between runs: waiting should cost one or two';
        },
    },
    {
        name: 'reads a letter off a wall by looking at it',
        timeout: 4 * MINUTE,
        player_at: [2, 0, 5],
        settings: { allow_vision: true },
        setup: async (w) => {
            // a red T on a white wall, the same from either side: only its shape tells what it is
            await w.fill(3, 0, 9, 9, 6, 9, 'white_concrete');
            await w.fill(4, 5, 9, 8, 5, 9, 'red_concrete');
            await w.fill(6, 1, 9, 6, 4, 9, 'red_concrete');
        },
        run: async (w) => {
            await w.say(`用眼睛看一下 ${abs(w, 6, 3, 9)} 那面白牆（用 lookAt 指令親眼看，不要掃描方塊），上面用紅色排了一個英文字母，是哪個字母？`);
            await w.untilSaid(/(^|[^A-Za-z])T([^A-Za-z]|$)/, 3.5 * MINUTE);
            // a scan tells the letter too, and cheaper; this is here for the eyes, so it has to have used them
            if (!/Image analysis:/.test(w.readLog())) throw new Error('it named the letter without looking at the wall');
        },
    },
    {
        name: 'writes code for a chequered floor',
        timeout: 8 * MINUTE,
        player_at: [2, 0, 5],
        setup: async (w) => {
            await w.command(`/give ${w.agent_name} white_wool 16`);
            await w.command(`/give ${w.agent_name} black_wool 16`);
        },
        run: async (w) => {
            await w.say(`寫一段程式（newAction）在地面上鋪一塊 5x5 的棋盤格：從 ${abs(w, 4, 0, 8)} 到 ${abs(w, 8, 0, 12)}，${abs(w, 4, 0, 8)} 那格放白色羊毛，相鄰的格子黑白交錯。材料在你身上。`);
            const wrong = () => {
                const off = [];
                for (let x = 4; x <= 8; x++) for (let z = 8; z <= 12; z++) {
                    const want = (x + z) % 2 === 0 ? 'white_wool' : 'black_wool';
                    if (nameAt(w, x, 0, z) !== want) off.push(`${abs(w, x, 0, z)} is ${nameAt(w, x, 0, z)}`);
                }
                return off;
            };
            await w.until(() => wrong().length === 0, 7 * MINUTE, 'the chequered floor to be laid').catch(() => {
                throw new Error(`${wrong().length} of 25 squares are wrong: ${wrong().slice(0, 4).join(', ')}`);
            });
            return 'compare how long the code requests take between runs';
        },
    },
    {
        name: 'writes code for a stepped pyramid',
        timeout: 8 * MINUTE,
        player_at: [2, 0, 5],
        setup: async (w) => {
            await w.command(`/give ${w.agent_name} cobblestone 48`);
        },
        run: async (w) => {
            await w.say(`寫一段程式（newAction）用鵝卵石蓋一座三層的實心金字塔：底層 5x5 從 ${abs(w, 4, 0, 8)} 到 ${abs(w, 8, 0, 12)}，第二層 3x3 在正中間，最上面正中間 1 格。材料在你身上。`);
            const wrong = () => {
                const off = [];
                for (let y = 0; y <= 2; y++) for (let x = 4; x <= 8; x++) for (let z = 8; z <= 12; z++) {
                    const inside = Math.abs(x - 6) <= 2 - y && Math.abs(z - 10) <= 2 - y;
                    const name = nameAt(w, x, y, z);
                    if ((name === 'cobblestone') !== inside) off.push(`${abs(w, x, y, z)} is ${name}`);
                }
                return off;
            };
            await w.until(() => wrong().length === 0, 7 * MINUTE, 'the pyramid to be built').catch(() => {
                throw new Error(`${wrong().length} blocks are wrong: ${wrong().slice(0, 4).join(', ')}`);
            });
        },
    },
];
