import {WorkerServices} from '../auth/WorkerServices';
import ReaderAnnotations from './ReaderAnnotations';

// The launcher mounts annotations outside the lazy workspace and its gate.
export default function WorkerAnnotations({launcher}: {launcher: HTMLElement}) {
  return <WorkerServices quiet><ReaderAnnotations launcher={launcher} /></WorkerServices>;
}
