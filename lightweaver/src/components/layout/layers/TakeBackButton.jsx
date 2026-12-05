import { lightsDirector } from '../../../lib/lightsDirector.js';

// The button only appears when another window of this browser holds the lights.
// It is the one way to take them back: nothing here ever does it by itself.
export function TakeBackButton({ testId }) {
  return (
    <button type="button" className="lyr-lights-take-back" data-testid={testId}
            onClick={() => { void lightsDirector.takeBack(); }}>Take back</button>
  );
}
