// The one description of "the project as the card is saved from it".
//
// Layout's Save to card (CardPushControl) and the footer's Save to card used to
// assemble their prepareCardDeployment input separately. The footer left out
// the compiled wiring (layer groups, arrangements, symmetry), the tuning
// settings and the palette, so it could write different sections than Layout
// and still mark the project installed. Both now build the input here.
import { normalizePatchBoard } from './patchBoard.js';
import { layoutInstallController } from './installController.js';

// Assemble the input from parts already in hand. CardPushControl receives its
// board and controller prepared by CardInstallAction, so it calls this one.
export function cardSaveProject({
  projectId,
  projectName,
  projectRevision,
  projectFingerprint,
  strips,
  patchBoard,
  wiring,
  compiledWiring,
  symSettings,
  sidesMirrored,
  standaloneController,
  shapeMap,
  palette,
} = {}) {
  return {
    projectId,
    projectName,
    projectRevision,
    ...(projectFingerprint ? { projectFingerprint } : {}),
    strips,
    patchBoard,
    wiring,
    compiledWiring,
    symSettings,
    sidesMirrored: sidesMirrored !== false,
    standaloneController,
    shapeMap,
    palette,
  };
}

// Build it from a serialized project (the footer has this) and the compiled
// wiring Studio holds. Applies the same preparation CardInstallAction does
// before Layout's save: the saved board is normalized against the strips, and
// the controller carries the compiled outputs with the default look first.
export function cardSaveProjectFromSnapshot(snapshot = {}, {
  compiledWiring,
  projectRevision,
  projectFingerprint,
  shapeMap = null,
} = {}) {
  const strips = snapshot.layout?.strips || [];
  return cardSaveProject({
    projectId: snapshot.id,
    projectName: snapshot.name,
    projectRevision,
    projectFingerprint,
    strips,
    patchBoard: normalizePatchBoard(snapshot.layout?.patchBoard, strips),
    wiring: snapshot.layout?.wiring,
    compiledWiring,
    symSettings: snapshot.pattern?.symSettings,
    sidesMirrored: snapshot.pattern?.sidesMirrored,
    standaloneController: layoutInstallController(snapshot.devices?.standaloneController, compiledWiring?.outputs || []),
    shapeMap,
    palette: snapshot.pattern?.palette,
  });
}
