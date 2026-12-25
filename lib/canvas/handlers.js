/**
 * Composition layer: action name → handler function.
 * Kept separate from tool.js (DSH adapter) so it has no host dependency and can be checked
 * against registry.ACTIONS by unit tests (see tests/canvas-arch.test.mjs).
 * Add a new action here + in registry.js; handler modules live in actions/ (one domain per file).
 */
import * as meta from './actions/meta.js';
import * as read from './actions/read.js';
import * as write from './actions/write.js';
import * as generate from './actions/generate.js';
import { versions } from './actions/versions.js';
import { upload } from './actions/upload.js';
import { download } from './actions/download.js';
import { syncStory } from './actions/sync-story.js';
import { ensure } from './actions/ensure.js';
import { defaultCanvas } from './actions/default-canvas.js';
import { archive, folders } from './actions/archive.js';
import { createSubject, listSubjects } from './actions/subject.js';
import { deleteCanvas, copyCanvas } from './actions/canvas-admin.js';
import { shareCanvas } from './actions/share.js';
import { videoStory } from './actions/video-story.js';

export const CANVAS_HANDLERS = {
  // meta
  schema: meta.schema,
  help: meta.help,
  doctor: meta.doctor,
  // read
  resolve: read.resolve,
  list: read.list,
  read: read.read,
  show: read.show,
  snapshot: read.snapshot,
  models: read.models,
  tools: read.tools,
  jobs: read.jobs,
  folders,
  subjects: listSubjects,
  // write (realtime-first element ops)
  updateCanvas: write.updateCanvas,
  add: write.add,
  update: write.update,
  move: write.move,
  duplicate: write.duplicate,
  delete: write.deleteElement,
  connect: write.connect,
  group: write.group,
  layout: write.layout,
  // write (platform REST: project bindings / defaults)
  ensure,
  default_canvas: defaultCanvas,
  // media / versions / story sync
  versions,
  upload,
  download,
  sync_story: syncStory,
  archive,
  // generation
  run: generate.run,
  run_status: generate.runStatus,
  apply_result: generate.applyResult,
  tool: generate.tool,
  tool_status: generate.toolStatus,
  create_subject: createSubject,
  delete_canvas: deleteCanvas,
  copy_canvas: copyCanvas,
  share_canvas: shareCanvas,
  video_story: videoStory,
};
