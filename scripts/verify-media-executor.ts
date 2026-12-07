import { verifiedMediaExecutor } from '../server/media/executor.js';
const { image } = await verifiedMediaExecutor();
process.stdout.write(`FFmpeg 8.1.4 verificado em ${image}.\n`);
