# Design blocks

Ready-made pieces of a design: a module with its reference circuit, a power
stage, an interface. Crossprobe stores them in **KiCad's own design-block
format** (KiCad 9+), so any KiCad user can add the library and use them there
too, and Crossprobe adds what KiCad's format has no place for: where each
value comes from, whether a person has checked it, and a checklist.

```
blocks/
  specs/                     the source of truth: one JSON per block
  images/                    <id>.svg (cropped schematic, for the page) and <id>.png (1200x630, social preview)
  library/
    crossprobe.kicad_blocks/                  a KiCad design-block library
      <id>.kicad_block/
        <id>.kicad_sch                        the schematic (KiCad)
        <id>.json                             description + keywords (KiCad)
        <id>.crossprobe.json                  sources, review status, parts, checklist (Crossprobe)
```

The files under `library/` and `images/` are generated and committed, so a
change is an ordinary diff. Images need `kicad-cli` and `rsvg-convert`; without
them the build skips them and keeps the committed ones.

## Public repository

The library is published to
[github.com/Crossprobe-AI/kicad-design-blocks](https://github.com/Crossprobe-AI/kicad-design-blocks)
on every change. Its README is generated from the `.crossprobe.json` files, so
edit blocks here, never there.

## How a block is made

1. **Draft a spec** (`blocks/specs/<id>.json`): the parts (KiCad symbol,
   value, footprint), the net each pin goes to, notes for the sheet, and a
   checklist, plus the `seo` title and description for its public page. AI can
   draft this from the datasheet. Every part and checklist
   item names its **source** (document and page) or is marked
   `"basis": "convention"` when it is common practice rather than something
   the document says.
2. **Generate:** `node scripts/build-blocks.mjs` (needs `npm run build` and
   KiCad's symbol libraries) turns the spec into the schematic in KiCad's
   layout, then checks it: citations resolve, and the schematic's nets, read
   with the same connectivity code the app uses, are exactly the spec's.
   Output is deterministic: rebuilding changes nothing. `--check` fails if
   the committed library is out of date.
3. **Review:** a person compares each value, pin and claim with its cited
   page and the rendered schematic. A source's title names the exact document
   and revision checked against (a newer revision needs a new review). Then
   `"status": "reviewed"`, `reviewedBy` (who reviewed) and `reviewedAt` are
   set. When an AI assistant has done that check against the cited revisions,
   the block is `"status": "checked"` instead, with `checkedBy` (naming the
   assistant) and `checkedAt`: it is no longer shown as a draft, but it is not
   reviewed, and the app still asks you to compare its values with the
   datasheet. A block that has had neither is a `draft` and is shown as one.
4. **Tests** (`npm test`) use KiCad as the oracle: KiCad must load every
   block, its netlist must equal the spec, and ERC may report only the
   unavoidable "power input not driven" (a block has no supply). Inserting a
   block into a KiCad demo project must give a netlist that KiCad and our code
   agree on.

## Using a block

`insertBlock` (in `@crossprobe/kicad-model`) copies a block's schematic into a
sheet with its library symbols, gives new parts references like `C?` and
instance data for the target project; `planAnnotation` in `unannotated` mode
then numbers them. Items that touch existing wires join their nets, so
`findFreeSpot` finds empty space below the sheet's content.

## Rules for content

- **Cite or label.** A claim from a document needs a page; anything else is
  `convention`. The checklist separates what is *required* by the datasheet
  from *recommended* practice and *info*.
- **Don't copy documents.** Values and pin assignments are facts, quoted with
  page numbers. Schematics are redrawn from KiCad's own symbols; text from a
  datasheet is not reproduced beyond short quotes.
- **Licenses.** Blocks are Apache-2.0. KiCad's symbols and footprints are
  CC-BY-SA 4.0 with KiCad's exception for designs that use them. Espressif's
  hardware guidelines are Apache-2.0; its datasheets are not, so we cite them.
- **Datasheet versions change.** Each source names the version it was read
  from. Re-check a block when the datasheet is revised.

## Blocks

| Block | Status | Source |
|---|---|---|
| `esp32-s3-wroom-1-minimal`: ESP32-S3-WROOM-1 module with decoupling, EN reset network and button, USB, UART, JTAG and boot header | checked | Espressif ESP32-S3-WROOM-1 & WROOM-1U datasheet v1.8 |
| `esp32-c3-wroom-02-minimal`: ESP32-C3-WROOM-02 module with decoupling, EN reset network and button, boot-strap pull-ups, USB, UART, JTAG and boot header | checked | Espressif ESP32-C3-WROOM-02 & WROOM-02U datasheet v1.7 |
| `rp2040-minimal`: RP2040 with decoupling, internal regulator capacitors, W25Q128JVS flash, 12 MHz crystal, USB and BOOTSEL | draft | Raspberry Pi, Hardware design with RP2040; MIT design files R3-S1 |
| `ap2112k-3v3-ldo`: 3.3 V LDO from 5 V, rated 600 mA (about 300 mA from 5 V in SOT25 without extra copper) | checked | Diodes AP2112 datasheet, DS39724 Rev. 2-2 |
| `mcp73831-li-ion-charger`: single-cell Li-ion charger, 500 mA (add an input transient suppressor for a hot-pluggable input) | checked | Microchip MCP73831/2 datasheet, DS20001984H |
| `usb-c-power-input`: USB-C receptacle as a 5 V sink with USB 2.0 data | checked | USB Type-C Cable and Connector Specification, Release 2.0 (August 2019) |
| `stm32h723-tfbga100-minimal`: STM32H723 (TFBGA-100, 0.8 mm) on one 3.3 V supply, LDO mode, no crystal: decoupling, VDDA filter, VCAP, NRST and BOOT0; every I/O ball labelled | draft | ST DS13313 Rev 5; AN5419 Rev 3 |
| `epm570-bga256-minimal`: MAX II EPM570 CPLD (FineLine BGA-256, 1.0 mm) on one 3.3 V supply: decoupling, JTAG pull-up and pull-down; every I/O ball labelled | draft | Altera MAX II Device Handbook, Section I; AN 428 |
| `tmc2209-stepper-driver`: TMC2209 two-phase stepper driver, UART-controlled, StealthChop: charge pump, 5VOUT and VS capacitors, 150 mΩ sense resistors (1.35 A RMS), 1k single-wire UART resistor, ENN pull-up, motor connector | checked | Analog Devices TMC2209 datasheet Rev. 1.09 |
| `tmc2226-stepper-driver`: the same circuit for the TMC2226, in its thermally enhanced HTSSOP-28 (1.6 A RMS per coil as a design guideline) | checked | Analog Devices TMC2226 datasheet Rev. 1.10 |
| `ecp5-85f-cabga381-minimal`: Lattice ECP5 LFE5U-85F (caBGA-381, 0.8 mm) on 1.1, 2.5 (filtered VCCAUX) and 3.3 V: per-ball decoupling, JTAG and configuration pulls, master SPI boot straps, nets for a configuration flash; every I/O ball labelled | draft | Lattice FPGA-TN-02038 v2.1; FPGA-DS-02012 v3.4; ECP5U-85 pinout |
| `li-ion-load-sharing`: load sharing for a Li-ion charger: the system runs from USB through a Schottky diode while a P-MOSFET disconnects the cell, and from the cell when USB is gone | draft (no MOSFET datasheet checked) | Microchip AN1149, DS01149A |
| `tps63001-buck-boost-3v3`: 3.3 V buck-boost from 1.8 to 5.5 V (a Li-ion cell, or 5 V through a diode): 1200 mA in step-down, 800 mA in boost | checked | TI TPS6300x datasheet, SLVS520C |
| `max-m10s-gnss-active-antenna`: u-blox MAX-M10S GNSS on 3.3 V (VIO_SEL open), with the active-antenna supply from VCC_RF (10 Ω, 27 nH, 10 nF) and a U.FL connector | checked | u-blox MAX-M10S Integration manual, UBX-20053088 R05 |
| `sx1262-lora-ipd-front-end`: SX1262 LoRa transceiver, 862 to 928 MHz, with Johanson's 0900FM15K0039 matching filter, DC-DC, TCXO on DIO3 and antenna-switch control on DIO2 | draft (VR_PA feed and decoupling values to fill in) | Semtech SX1261/2 datasheet Rev. 1.2; AN1200.40 Rev 1.1; Johanson 0900FM15K0039 datasheet Rev. 2.0; Johanson AN101 Rev. 1.1 |

Blocks combine: take 3.3 V for the RP2040 or ESP32 block from the LDO block.

## PCB layouts

A spec may carry a `layout`: part positions, tracks and vias (mm, KiCad board
coordinates), plus layout rules with the same citation rules as the checklist.
The build writes `<id>.kicad_pcb` next to the schematic and a layout picture
(`blocks/images/<id>-pcb.svg`). KiCad's DRC with schematic parity must pass:
the only findings allowed are the missing board outline (a block takes the
board it is placed on) and, for modules, drill sizes and library-mismatch
notes that come from KiCad's own footprint.

| Block | Layout |
|---|---|
| `ap2112k-3v3-ldo`, `mcp73831-li-ion-charger`, `usb-c-power-input` | placed and routed |
| `esp32-s3-wroom-1-minimal`, `esp32-c3-wroom-02-minimal` | placement (`"routed": false`) with antenna keep-out clear, plus the critical nets routed: 3V3 decoupling, ground pin, EN reset network; the rest is a ratsnest |
| `stm32h723-tfbga100-minimal`, `epm570-bga256-minimal` | 4 layers (GND and +3V3 planes inside), the BGA fanned out when the block is built (`"fanout"`: dogbones to vias between the balls, every I/O ball escaped past the ball field), decoupling on the back, all routed |
| `ecp5-85f-cabga381-minimal` | the same on 6 layers: GND plane, two escape layers, and a split power plane (+3V3 with a +1V1 island) |
| `rp2040-minimal` | placement only: decoupling at the supply pins, crystal at XIN/XOUT, flash near the QSPI pins; nothing routed (0.4 mm pitch fan-out depends on your rules) |
| `tmc2209-stepper-driver` | placement only: sense resistors at BRA and BRB, 5VOUT, charge-pump and VS capacitors at their pins, the bulk capacitor and motor connector beside it; nothing routed |
| `tmc2226-stepper-driver` | placement only: sense resistors at BRA and BRB (pins 27 and 2, either side of the package), the VS capacitors at pins 3 and 26, the charge-pump and 5VOUT capacitors along the left row, the bulk capacitor above and the motor connector beside it; nothing routed |
| `li-ion-load-sharing`, `tps63001-buck-boost-3v3` | placement only, after the datasheet's layout (TPS63001: Figure 20, inductor and capacitors at the IC); nothing routed |
| `max-m10s-gnss-active-antenna` | placement only: the antenna supply parts at RF_IN and VCC_RF, the connector beside RF_IN; nothing routed (the RF line is 50 Ω on your stack-up) |
| `sx1262-lora-ipd-front-end` | placement only: the IPD at the RF pins, the VR_PA feed at pin 24, the TCXO network at XTA, the DC-DC parts at VREG and DCC_SW; nothing routed |

`fabReferences` puts reference designators on the fab layer in dense placements.

A BGA breakout uses more of the layout: `layers: 4` or `6`, parts on the back
(`side: "back"`), `zones` (planes, filled by the build; a zone of higher `priority` makes an island in another, a split plane), `netClasses` (by the
spec's net names) and `boardRules` (design-rule minimums, KiCad's names), and
`fanout`, the BGAs to fan out. The build then does what Route all does with a
BGA on the board: the fan-out (`fanoutBga`, every labelled ball, even one with
no other pad in the block), each pad of a plane's net to its plane, the rest
routed (nets with the most pads first, then again from outside the ball field
for what joins balls inside it), the zones filled. The net classes and minimums go into the project the
block's DRC runs in, and the block's page lists them: a board the block goes
into needs them too. `ercExpected` names the ERC findings a block has by design
(a breakout's labels each sit on one pin), with why.

"Add block" in the app and "Open in Crossprobe" put the footprints (and
copper, when the block is routed) on the project's board, linked to the new
schematic symbols. Layouts are drafts too: review them with the schematic.
