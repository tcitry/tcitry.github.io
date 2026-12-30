// Private stdin/stdout protocol used only by rehearse.py in an isolated runtime.
import {json} from 'node:stream/consumers';
import {rehearse, recoverPoint} from './rehearsal.mjs';
const action=process.argv[2];
if(process.stdin.isTTY || !['rehearse','recoverPoint'].includes(action) || process.argv.length!==3 ||
   process.env.HOME!==process.env.TMPDIR || !process.env.HOME) throw Error('INVALID_REHEARSAL');
const fn=action==='rehearse'?rehearse:recoverPoint;
const output=await fn(process.env.HOME,await json(process.stdin));
process.stdout.write('RESULT '+JSON.stringify(output)+'\n');
