/**
 * Every user-facing string of the studio. English for v0.1; a Dutch table can
 * be added next to it without touching components.
 */
export const strings = {
  appName: 'Lynk Motion',
  undo: 'Undo', redo: 'Redo', exportButton: 'Export',
  connecting: 'Connecting to lynk studio…',
  disconnected: 'Connection lost — reconnecting…',
  tabs: { media: 'Media', text: 'Text', captions: 'Captions', elements: 'Elements', inspector: 'Inspector', transcript: 'Transcript' },
  media: {
    import: 'Import media', drop: 'Drop video, audio or images here', empty: 'No media yet. Import a video to start.',
    analyzing: 'Analysing…', addToTimeline: 'Add to timeline', transcribe: 'Transcribe', retranscribe: 'Re-transcribe', retranscribeConfirm: 'Replace the transcript? Words you corrected by hand will be lost.', cutout: 'Cut out subject',
    cutoutHint: 'Uses remove.bg (images) or Replicate (video); needs an API key',
    transcribing: (name: string) => `Transcribing ${name}…`, cuttingOut: (name: string) => `Cutting out ${name}…`,
    silences: (n: number) => `${n} ${n === 1 ? 'silence' : 'silences'}`, words: (n: number) => `${n} ${n === 1 ? 'word' : 'words'}`,
  },
  text: { add: 'Add text', placeholder: 'Your text', presets: 'Text styles', animations: 'Text animation' },
  captions: {
    generate: 'Generate captions', regenerate: 'Regenerate captions', needTranscript: 'Transcribe a clip first: captions follow the spoken words through every cut.',
    style: 'Caption style', words: 'Words per page',
  },
  elements: { templates: 'Templates', shapes: 'Shapes', scenes: '3D scenes', add: 'Add' },
  inspector: {
    empty: 'Select a clip to edit it. Tip: click the viewer or the timeline.', timing: 'Timing', start: 'Start', duration: 'Duration', end: 'End',
    transform: 'Transform', x: 'X', y: 'Y', scale: 'Scale', rotation: 'Rotation', opacity: 'Opacity', keyframe: 'Keyframe at playhead',
    animation: 'Animation', in: 'In', out: 'Out', loop: 'Loop', textAnim: 'Text', none: 'None',
    text: 'Text', style: 'Style', font: 'Font', size: 'Size', color: 'Colour', weight: 'Weight', align: 'Align', uppercase: 'Uppercase',
    stroke: 'Outline', background: 'Background', highlight: 'Highlight',
    audio: 'Audio', volume: 'Volume', speed: 'Speed', fadeIn: 'Fade in', fadeOut: 'Fade out', mute: 'Mute',
    preset: 'Preset', outlineWidth: 'Outline width', boxColour: 'Box colour', clipId: 'Clip id (use it in ops)',
    keyframeHint: 'Move the playhead over the clip to keyframe', keyColour: 'Key colour', transitionType: 'Type',
    filters: 'Filters', brightness: 'Brightness', contrast: 'Contrast', saturate: 'Saturation', blur: 'Blur',
    transition: 'Transition in', fit: 'Fit', shape: 'Shape', fill: 'Fill', width: 'Width', height: 'Height', radius: 'Radius',
    scene: 'Scene', params: 'Parameters', delete: 'Delete clip', duplicate: 'Duplicate', chroma: 'Chroma key',
    captionMode: 'Mode', activeColor: 'Active word', captionWords: 'Caption words',
  },
  transcript: {
    empty: 'No transcript yet.', hint: 'Click a word to jump there · double-click to correct it · select words and press Cut to remove them from the video.',
    cut: 'Cut selection', selected: (n: number) => `${n} words selected`, edit: 'Correct word',
  },
  timeline: {
    select: 'Select (V)', split: 'Split at playhead (S)', snap: 'Snapping', ripple: 'Ripple', rippleHint: 'Ripple: moving, trimming and deleting push or pull later clips', zoomIn: 'Zoom in', zoomOut: 'Zoom out',
    removeSilences: 'Remove silences', addTrack: 'Add track', mute: 'Mute', hide: 'Hide', lock: 'Lock', empty: 'Drag media here or use “Add to timeline”.',
  },
  export: {
    title: 'Export video', platform: 'Platform', quality: 'Quality', targetSize: 'Target size (MB, optional)', start: 'Export',
    rendering: 'Rendering', encoding: 'Encoding', audio: 'Mixing audio', done: 'Done', failed: 'Export failed', open: 'Download', close: 'Close',
    stages: { prepare: 'Preparing', audio: 'Mixing audio', render: 'Rendering frames', encode: 'Encoding H.264', done: 'Done' } as Record<string, string>,
    quality_small: 'Small file', quality_balanced: 'Balanced', quality_high: 'High quality', again: 'Export again',
  },
  viewer: {
    safeZone: 'Safe zone', safeZoneHint: 'Show where platform UI covers the video',
    toStart: 'Go to start (Home)', prevFrame: 'Previous frame (←)', play: 'Play/pause (Space)', nextFrame: 'Next frame (→)', toEnd: 'Go to end (End)',
    outsideClip: 'Move the playhead onto the clip to change it here.',
    locked: 'This clip is on a locked track.',
    crop: 'Crop', cropHint: 'Crop the selected video or image by dragging its edges (C)',
    cropUnavailable: 'Select one video or image clip to crop it',
    cropKeyframes: 'Crop applied. The clip is animated, so the scale and position that keep the picture in place were keyed at the playhead only.',
    zoomFit: 'Fit', zoomHint: 'Viewer zoom (Ctrl+wheel at the pointer, hold Space and drag to pan)',
  },
  fields: { scrub: 'Drag to change' },
  common: { dismiss: 'Dismiss', zoom: 'Zoom' },
  shapes: { box: 'Box', circle: 'Circle', line: 'Line', progress: 'Progress' },
  activity: { by: (source: string) => `Edited by ${source}` },
  errors: { op: 'Edit rejected' },
} as const;
