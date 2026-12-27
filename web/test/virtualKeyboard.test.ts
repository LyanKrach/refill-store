import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateVirtualKeyboard } from '../src/lib/virtualKeyboard.ts';

test('detecta teclado con interactive-widget=resizes-content y recupera al cerrar con botón Atrás', () => {
  // Carga inicial en móvil portrait
  const initial = evaluateVirtualKeyboard(
    { width: 393, innerHeight: 760, visualViewportHeight: 760, visualViewportScale: 1 },
    null
  );
  assert.equal(initial.open, false);
  assert.equal(initial.baseline.baselineHeight, 760);

  // Barra de direcciones se oculta al hacer scroll -> sube la altura base
  const barHidden = evaluateVirtualKeyboard(
    { width: 393, innerHeight: 816, visualViewportHeight: 816, visualViewportScale: 1 },
    initial.baseline
  );
  assert.equal(barHidden.open, false);
  assert.equal(barHidden.baseline.baselineHeight, 816);

  // Barra de direcciones reaparece (56px) -> NO es falso positivo
  const barShown = evaluateVirtualKeyboard(
    { width: 393, innerHeight: 760, visualViewportHeight: 760, visualViewportScale: 1 },
    barHidden.baseline
  );
  assert.equal(barShown.open, false);

  // Se abre teclado en Chrome Android con resizes-content (ambos se encogen)
  const kbOpen = evaluateVirtualKeyboard(
    { width: 393, innerHeight: 430, visualViewportHeight: 430, visualViewportScale: 1 },
    barShown.baseline
  );
  assert.equal(kbOpen.open, true);
  assert.equal(kbOpen.baseline.baselineHeight, 816);

  // Botón Atrás cierra el teclado sin blur: vuelve a 760px y debe reaparecer de inmediato
  const afterBack = evaluateVirtualKeyboard(
    { width: 393, innerHeight: 760, visualViewportHeight: 760, visualViewportScale: 1 },
    kbOpen.baseline
  );
  assert.equal(afterBack.open, false);
});

test('detecta teclado con resizes-visual (iOS/WebView) y reinicia al rotar o pasar a escritorio', () => {
  const initial = evaluateVirtualKeyboard(
    { width: 390, innerHeight: 780, visualViewportHeight: 780, visualViewportScale: 1 },
    null
  );
  const kbVisual = evaluateVirtualKeyboard(
    { width: 390, innerHeight: 780, visualViewportHeight: 460, visualViewportScale: 1 },
    initial.baseline
  );
  assert.equal(kbVisual.open, true);

  // Zoom con pellizco no debe ocultar la barra
  const zoomed = evaluateVirtualKeyboard(
    { width: 390, innerHeight: 780, visualViewportHeight: 420, visualViewportScale: 1.5 },
    initial.baseline
  );
  assert.equal(zoomed.open, false);

  // Rotación a horizontal cambia ancho -> reinicia baseline sin quedarse bloqueado
  const rotated = evaluateVirtualKeyboard(
    { width: 760, innerHeight: 390, visualViewportHeight: 390, visualViewportScale: 1 },
    kbVisual.baseline
  );
  assert.equal(rotated.open, false);
  assert.equal(rotated.baseline.baselineHeight, 390);

  // Escritorio (>= 768px) siempre false
  const desktop = evaluateVirtualKeyboard(
    { width: 1280, innerHeight: 800, visualViewportHeight: 400, visualViewportScale: 1 },
    null
  );
  assert.equal(desktop.open, false);
});
