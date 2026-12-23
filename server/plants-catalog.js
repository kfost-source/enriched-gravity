// SPDX-License-Identifier: AGPL-3.0-or-later
// Starting plans for common hydroponic plants: growth stages, how long each usually takes, and
// the ranges to aim for. These are general starting points, not rules: varieties and nutrient
// brands differ, so the owner can edit every number for each batch.
//
// The pH and EC of the main growing stage of basil, cucumber, spinach, strawberry and tomato are
// based on Oklahoma State University Extension's guide HLA-6722. The other numbers are common
// practice and do not come from one source. Young plants get weaker feed. Units: EC in mS/cm,
// temperatures in °C, humidity in %, light in hours a day.

const stage = (id, name, days, ph, ec, water_temp, air_temp, humidity, light_hours) => ({
  id, name, days, targets: Object.fromEntries(Object.entries({ ph, ec, water_temp, air_temp, humidity, light_hours }).filter(([, r]) => r)),
});
const sprout = (days, air = [20, 25]) => stage('sprouting', 'Sprouting', days, [5.5, 6.5], [0, 0.6], [18, 24], air, [60, 80], null);

const leafy = ({ sprouting = 5, seedling = 14, growing = 25, harvest = 7, ph, ec, water = [18, 22], air, light = [14, 16] }) => [
  sprout(sprouting),
  stage('seedling', 'Seedling', seedling, ph, [0.6, 1.2], water, air, [55, 75], light),
  stage('growing', 'Growing', growing, ph, ec, water, air, [50, 70], light),
  stage('harvest', 'Ready to harvest', harvest, ph, ec, water, air, [50, 70], light),
];
const fruiting = ({ sprouting = 7, seedling = 21, growing = 28, flowering = 21, harvest = 60, ph, ec, water = [18, 24], air, light = [14, 16] }) => [
  sprout(sprouting, [22, 28]),
  stage('seedling', 'Seedling', seedling, ph, [0.8, 1.4], water, air, [60, 75], light),
  stage('growing', 'Growing leaves', growing, ph, [Math.max(1.2, ec[0] - 0.4), ec[1]], water, air, [55, 70], light),
  stage('flowering', 'Flowering', flowering, ph, ec, water, air, [50, 65], light),
  stage('harvest', 'Fruiting and harvest', harvest, ph, ec, water, air, [50, 65], light),
];

export const PLANTS = [
  { id: 'basil', name: 'Basil', stages: leafy({ sprouting: 7, ph: [5.5, 6], ec: [1, 1.6], water: [20, 24], air: [20, 28], harvest: 30 }) },
  { id: 'lettuce', name: 'Lettuce', stages: leafy({ sprouting: 4, ph: [5.5, 6.5], ec: [1.2, 1.8], air: [16, 23] }) },
  { id: 'spinach', name: 'Spinach', stages: leafy({ sprouting: 8, ph: [6, 7], ec: [1.8, 2.3], water: [16, 21], air: [14, 21], light: [10, 12] }) },
  { id: 'kale', name: 'Kale and other greens', stages: leafy({ growing: 30, harvest: 30, ph: [5.5, 6.5], ec: [1.2, 2], air: [15, 23] }) },
  { id: 'herbs', name: 'Other herbs', stages: leafy({ sprouting: 10, growing: 30, harvest: 30, ph: [5.5, 6.5], ec: [1, 1.8], air: [18, 25] }) },
  { id: 'microgreens', name: 'Microgreens', stages: [sprout(3), stage('growing', 'Growing', 7, [5.5, 6.5], [0, 1.2], [18, 22], [18, 24], [40, 60], [12, 16]), stage('harvest', 'Ready to harvest', 3, [5.5, 6.5], [0, 1.2], [18, 22], [18, 24], [40, 60], [12, 16])] },
  { id: 'tomato', name: 'Tomato', stages: fruiting({ ph: [6, 6.5], ec: [2, 4], air: [18, 27] }) },
  { id: 'pepper', name: 'Pepper', stages: fruiting({ sprouting: 10, ph: [5.5, 6.5], ec: [1.8, 2.8], air: [20, 28] }) },
  { id: 'cucumber', name: 'Cucumber', stages: fruiting({ sprouting: 4, seedling: 14, growing: 21, flowering: 14, ph: [5, 5.5], ec: [1.7, 2], air: [21, 28] }) },
  { id: 'strawberry', name: 'Strawberry', stages: fruiting({ sprouting: 21, seedling: 35, growing: 35, ph: [5.8, 6.2], ec: [1.8, 2.2], air: [16, 25] }) },
  { id: 'other', name: 'Something else', stages: leafy({ growing: 30, harvest: 14, ph: [5.5, 6.5], ec: [1, 2], air: [18, 26] }) },
];
