/**
 * The Aura word lists (D164): 256 adjectives and 256 nouns, 3 to 7 lowercase letters each. Reserved for the readable
 * names of AuraOS systems; the neutral list other services use shares no noun with this one. Source: the `aura`
 * profile of `namespace-names` in lakner-io/nip.nz (0661042). Data only. A word is never removed: a system may carry it.
 */
const list = (s: string): readonly string[] => Object.freeze(s.trim().split(/\s+/));

export const SYSTEM_NAME_ADJECTIVES = list(`
  active aerial agile airy alien alight alpine amber analog ancient apt aquatic arcane arctic astral atomic avid
  azure balmy bare binary bold bright brisk broad bronze buoyant calm candid canny charged cheery clear clever
  cloaked cold compact cool cosmic crimson crisp cyber dapper daring dark deep deft digital direct distant
  docile dreamy dry dusty dynamic eager early earthy elastic elven epic even exact exotic fabled faceted faint
  fair fancy fast fierce fiery final fine fit flaming flat floral fluid flying focal foggy fond fractal free
  fresh frosty full gentle giant gilded glacial glad glassy glossy glowing golden grand green grey hardy hazel
  heated heroic hidden high hollow humble hushed icy ideal indigo inner ionized ivory jovial joyful keen kind
  kinetic latent leafy level lilac lit lively lofty lone loyal lucid lucky lunar lush magical major marine matte
  mellow mighty mild minor minute misty modern modest mossy muted native neat neon nimble noble north novel
  oceanic olive opaque open optic orbital outer pale pearly petite pink planar plucky primal prime proud pure
  quaint quantum quick quiet radiant rapid rare ready red regal remote retro rich rising rosy royal ruddy rugged
  rusty sandy satin scarlet serene shaded shadowy sharp sheer shiny silent silky silver sleek slim smart smoky
  snowy soft solid sonic souther sparse spatial speedy spiral stable stark steady steel stellar still stormy
  strong subtle sunlit sunny supreme tall tawny teal tender thin tidal tinted tiny tough traced trim true twilit
  vector virtual vivid void warm wavy western white wild windy winged wise witty woven young zesty
`);

export const SYSTEM_NAME_NOUNS = list(`
  aether apex arc arch aries arrow aster atlas atom aurora axis basalt beacon beam bear birch blaze bloom bolt
  bonfire boreal branch breeze bridge brook byte cactus canyon cape cedar cell charm chip circle circuit citadel
  cliff cloud cluster coast cobalt comet comms coral core cosmos cove crane crest crystal cube cygnus dawn delta
  desert dew diode drift drone dune dust eagle earth echo edge ember engine equinox ether falcon fern fiber
  finch fire flare fleet flint flow flux forge fox frost fusion galaxy gate gecko gem ghost glade glide glider
  globe glyph gnat gorge grain grove gust halo harbor hare hawk haze helix helm heron hive horizon ice ion iris
  isle jade jet jewel jolt juniper kite lagoon lance laser leaf lens light lily lynx maple mars mast matrix maze
  mecha mesa meteor mint mirage mist module moon moss mote mount nebula nexus node nova oak oasis odin onyx
  orbit osprey otter owl palm panda peak pearl pebble pegasus petal phoenix photon pine pixel planet plume point
  polar pulse puma quark quartz quest radar rain raven ray reef relay ridge rift river robin rocket root rover
  ruby rune sail sand saturn scout seal seed shard shell shore signal silk slate slope snow solar spark spear
  spire sprout star steam stem stone storm stream sun surge swan swift talon terra thorn tide tiger topaz torch
  tower trace trail tree trek triton tulip tundra twig umbra vale valley vapor vega venus vertex vine viola
  viper vista vortex wave wavelet whale wheat wing winter wolf wren zephyr zinc
`);
