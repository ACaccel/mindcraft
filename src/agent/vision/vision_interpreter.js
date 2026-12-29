import { Vec3 } from 'vec3';
import { Camera } from "./camera.js";
import fs from 'fs';

const VIEW_IDLE_MS = 10000; // the view's camera stops this long after the last frame was asked for
const DEMAND_IDLE_MS = 5 * 60000; // with "on_demand", this long after the last look or frame

export class VisionInterpreter {
    constructor(agent, allow_vision, CameraClass = Camera) {
        this.CameraClass = CameraClass; // replaced in tests, which have no GL
        this.agent = agent;
        this.allow_vision = allow_vision;
        this.fp = './bots/'+agent.name+'/screenshots/';
        this.camera = null;
        this.camera_error = null;
        this.last_view_request = 0;
        this.last_look = 0;
        // vision needs the camera ready whenever the model looks. otherwise it only runs while someone watches the
        // view in the MindServer page, since while rendering it takes about a core of CPU and 700 MB of memory.
        // with "on_demand" it is also started when the model looks, and kept a while for the next look
        if (allow_vision && allow_vision !== 'on_demand')
            this.startCamera();
        this.idle_check = setInterval(() => {
            if (this.camera && this.cameraIdle()) this.stopCamera();
        }, VIEW_IDLE_MS / 2);
    }

    cameraIdle() {
        if (this.allow_vision === 'on_demand')
            return Date.now() - Math.max(this.last_look, this.last_view_request) > DEMAND_IDLE_MS;
        return !this.allow_vision && Date.now() - this.last_view_request > VIEW_IDLE_MS;
    }

    startCamera() {
        console.log('Starting camera.');
        try {
            // the view in the page is small, so it sees less far than vision does, for a quarter of the memory
            this.camera = new this.CameraClass(this.agent.bot, this.fp, this.allow_vision ? 12 : 6);
            this.camera_error = null;
        } catch (err) {
            this.camera_error = err;
            console.warn('Could not start the camera:', err);
        }
    }

    stopCamera() {
        this.camera?.close();
        this.camera = null;
        console.log('Camera stopped, it has not been used for a while.');
    }

    /**
     * A picture of what the bot sees, for the view in the MindServer page. Starts the camera if it isn't running.
     * @returns {Promise<{frame?: Buffer, status?: string}>} a JPEG frame, or why there is none.
     */
    async getViewFrame() {
        this.last_view_request = Date.now();
        if (!this.camera && !this.camera_error) this.startCamera();
        const error = this.camera_error ?? this.camera?.error;
        if (error) return { status: `view failed: ${error.message ?? error}` };
        if (!this.camera?.ready) return { status: 'view loading' };
        return { frame: await this.camera.render(0.7) };
    }

    /**
     * Turns to a block or entity, takes a picture and has the vision model say what is in it.
     * @param {{block: Block} | {entity: Entity}} found - what to look at, as a target resolves to.
     * @returns {Promise<string>} what was looked at and what the model saw.
     */
    async lookAt(found) {
        if (!this.allow_vision || !this.agent.prompter.vision_model.sendVisionRequest) {
            return "Vision is disabled. Use other methods to describe the environment.";
        }
        if (this.allow_vision === 'on_demand') {
            this.last_look = Date.now();
            // capture() waits until the new camera has the world drawn
            if (!this.camera && !this.camera_error) this.startCamera();
        }
        if (!this.camera || this.camera_error || this.camera.error)
            return "The camera could not be started, so there is nothing to look with. Use other methods to describe the environment.";
        const bot = this.agent.bot;
        let point, what;
        if (found.block) {
            point = found.block.position.offset(0.5, 0.5, 0.5);
            what = `${found.block.name} at (${found.block.position.x}, ${found.block.position.y}, ${found.block.position.z})`;
        } else {
            const entity = found.entity;
            point = entity.position.offset(0, entity.height ?? 1, 0);
            what = entity.type === 'player' ? `player ${entity.username}` : `${entity.name} (entity ${entity.id})`;
        }
        // turned at once: a smooth turn is still under way when this returns, and the picture is of where the
        // head was
        await bot.lookAt(point, true);
        const filename = await this.camera.capture();
        return `Looking at ${what}\nImage analysis: "${await this.analyzeImage(filename)}"`;
    }

    getCenterBlockInfo() {
        const bot = this.agent.bot;
        const maxDistance = 128; // Maximum distance to check for blocks
        const targetBlock = bot.blockAtCursor(maxDistance);
        
        if (targetBlock) {
            return `Block at center view: ${targetBlock.name} at (${targetBlock.position.x}, ${targetBlock.position.y}, ${targetBlock.position.z})`;
        } else {
            return "No block in center view";
        }
    }

    async analyzeImage(filename) {
        try {
            const imageBuffer = fs.readFileSync(`${this.fp}/${filename}.jpg`);
            const messages = this.agent.history.getHistory();

            const blockInfo = this.getCenterBlockInfo();
            const result = await this.agent.prompter.promptVision(messages, imageBuffer);
            return result + `\n${blockInfo}`;

        } catch (error) {
            console.warn('Error reading image:', error);
            return `Error reading image: ${error.message}`;
        }
    }
} 