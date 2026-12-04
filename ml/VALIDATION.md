# ML validation (simulated plant, labelled faults)

Held-out test set: 90 days (generator seed 99, fault seed 13), never used for tuning.
Tuning set: 120 days (seed 11, fault seed 7). All numbers are from `python -m ml.validate`.
Simulated data is cleaner than a real plant: these numbers are an upper bound, not a promise.

## 1. Anomaly detection (PCA-MSPC T²/SPE, Isolation Forest), 5-minute windows, running only
Model fitted on the first 14 days (labelled faults skipped), press: one model per product.
Alarm = 3 of the last 6 windows over a limit. Faults starting in the fit period are not scored.
Jams (stops) are not scored here: the machine state shows them directly.

| Machine | Method | Alarms | Precision | Recall | False alarms / week | Time in false alarm | Recall by fault (found/n, median delay) |
|---|---|---|---|---|---|---|---|
| PRESS-01 | mspc | 207 | 0.99 | 1.00 | 0.3 | 0.3 % | punch_wear 2/2 (474 min); sticking 3/3 (13 min); feeder_starvation 4/4 (9 min) |
| PRESS-01 | iforest | 73 | 0.86 | 0.67 | 1.1 | 0.8 % | punch_wear 2/2 (6890 min); sticking 0/3 (- min); feeder_starvation 4/4 (11 min) |
| PRESS-01 | both | 66 | 0.95 | 0.67 | 0.3 | 0.3 % | punch_wear 2/2 (6890 min); sticking 0/3 (- min); feeder_starvation 4/4 (11 min) |
| AHU-03 | mspc | 31 | 0.32 | 0.57 | 1.9 | 5.6 % | particle_burst 5/9 (9 min); filter_clog 1/1 (180 min); humidifier_fail 1/3 (44 min); fan_belt_slip 1/1 (82 min) |
| AHU-03 | iforest | 131 | 0.62 | 0.29 | 4.6 | 2.8 % | particle_burst 1/9 (0 min); filter_clog 1/1 (895 min); humidifier_fail 1/3 (47 min); fan_belt_slip 1/1 (2492 min) |
| AHU-03 | both | 129 | 0.63 | 0.29 | 4.4 | 2.8 % | particle_burst 1/9 (0 min); filter_clog 1/1 (895 min); humidifier_fail 1/3 (47 min); fan_belt_slip 1/1 (2492 min) |
| PUMP-07 | mspc | 37 | 0.92 | 0.80 | 0.3 | 0.1 % | bearing_wear 2/2 (1446 min); cavitation 2/3 (9 min) |
| PUMP-07 | iforest | 396 | 0.98 | 1.00 | 0.8 | 4.7 % | bearing_wear 2/2 (1799 min); cavitation 3/3 (8 min) |
| PUMP-07 | both | 393 | 0.98 | 1.00 | 0.8 | 4.7 % | bearing_wear 2/2 (1799 min); cavitation 3/3 (8 min) |

Tuning set, same table:

| Machine | Method | Alarms | Precision | Recall | False alarms / week | Time in false alarm | Recall by fault |
|---|---|---|---|---|---|---|---|
| PRESS-01 | mspc | 213 | 0.87 | 0.90 | 2.2 | 0.7 % | punch_wear 2/2 (1888 min); sticking 3/3 (0 min); feeder_starvation 4/5 (7 min) |
| PRESS-01 | iforest | 56 | 0.61 | 0.80 | 1.7 | 0.7 % | punch_wear 2/2 (5868 min); sticking 1/3 (375 min); feeder_starvation 5/5 (15 min) |
| PRESS-01 | both | 54 | 0.63 | 0.80 | 1.5 | 0.6 % | punch_wear 2/2 (5868 min); sticking 1/3 (375 min); feeder_starvation 5/5 (15 min) |
| AHU-03 | mspc | 26 | 0.50 | 0.77 | 0.9 | 0.1 % | humidifier_fail 3/3 (43 min); particle_burst 5/8 (8 min); filter_clog 1/1 (180 min); fan_belt_slip 1/1 (41 min) |
| AHU-03 | iforest | 54 | 0.76 | 0.15 | 0.9 | 0.3 % | humidifier_fail 0/3 (- min); particle_burst 0/8 (- min); filter_clog 1/1 (1340 min); fan_belt_slip 1/1 (586 min) |
| AHU-03 | both | 53 | 0.77 | 0.15 | 0.8 | 0.3 % | humidifier_fail 0/3 (- min); particle_burst 0/8 (- min); filter_clog 1/1 (1340 min); fan_belt_slip 1/1 (586 min) |
| PUMP-07 | mspc | 54 | 0.85 | 0.67 | 0.5 | 2.8 % | cavitation 2/4 (10 min); bearing_wear 2/2 (1527 min) |
| PUMP-07 | iforest | 315 | 1.00 | 1.00 | 0.1 | 2.7 % | cavitation 4/4 (4 min); bearing_wear 2/2 (1780 min) |
| PUMP-07 | both | 315 | 1.00 | 1.00 | 0.1 | 2.7 % | cavitation 4/4 (4 min); bearing_wear 2/2 (2250 min) |

Tag named first by the contribution plot, per fault kind (test set):

- PRESS-01 punch_wear: MainForce x1, MotorCurrent x1
- PRESS-01 sticking: EjectionForce x3
- PRESS-01 feeder_starvation: EjectionForce x2, TabletWeight x1, FillDepth x1
- AHU-03 particle_burst: Particles5 x3, Particles05 x1, FanSpeed x1
- AHU-03 filter_clog: FanSpeed x1
- AHU-03 fan_belt_slip: FanSpeed x1
- AHU-03 humidifier_fail: RoomRH x1
- PUMP-07 bearing_wear: VibRMS x1, VibPeak x1
- PUMP-07 cavitation: DischargePressure x2

## 2. Predictive maintenance (trend + RUL), evaluated every 6 h using only past data

| Signal | Alerts (warn/alarm) | Precision | False alerts / week | Per fault: first warn/alarm, days before failure (first 'watch'); RUL error at first warn vs real threshold crossing |
|---|---|---|---|---|
| PUMP-07.VibRMS | 2 | 1.00 | 0.00 | bearing_wear: 8.5 d (20.0 d), RUL err 0.6 d; bearing_wear: 9.7 d (17.4 d), RUL err -0.1 d |
| PUMP-07.BearingTemp | 0 | - | 0.00 | bearing_wear: MISSED; bearing_wear: MISSED |
| PRESS-01.EjectionForce | 4 | 1.00 | 0.00 | punch_wear: 11.5 d (18.8 d), RUL err -0.2 d; punch_wear: 11.8 d (18.8 d), RUL err 3.2 d |
| PRESS-01.MainForce | 5 | 1.00 | 0.00 | punch_wear: 8.5 d (18.5 d), RUL err - d; punch_wear: 14.0 d (18.8 d), RUL err 0.1 d |
| AHU-03.FilterDP | 2 | 0.50 | 0.09 | filter_clog: 11.8 d (14.0 d), RUL err -2.4 d |

Tuning set:

| Signal | Alerts | Precision | False / week | Per fault |
|---|---|---|---|---|
| PUMP-07.VibRMS | 2 | 1.00 | 0.00 | bearing_wear: 10.1 d (18.3 d), RUL err -0.2 d; bearing_wear: 10.1 d (25.4 d), RUL err - d |
| PUMP-07.BearingTemp | 0 | - | 0.00 | bearing_wear: MISSED; bearing_wear: MISSED |
| PRESS-01.EjectionForce | 4 | 1.00 | 0.00 | punch_wear: 16.5 d (17.0 d), RUL err - d; punch_wear: 11.7 d (18.9 d), RUL err -0.2 d |
| PRESS-01.MainForce | 6 | 1.00 | 0.00 | punch_wear: 14.2 d (17.0 d), RUL err -2.4 d; punch_wear: 8.7 d (18.9 d), RUL err - d |
| AHU-03.FilterDP | 1 | 1.00 | 0.00 | filter_clog: 10.8 d (14.0 d), RUL err -1.3 d |

## 3. Golden batch (DTW + bands), batch level, press

| Product | Golden | Test batches | Bad | Precision | Recall | Good batches flagged (of them early wear) | Recall by fault |
|---|---|---|---|---|---|---|---|
| MET850 | 25 | 98 | 41 | 0.84 | 1.00 | 8 = 0.14 (2) | punch_wear 37/37, feeder_starvation 2/2, sticking 4/4 |
| PARA500 | 26 | 98 | 35 | 0.81 | 1.00 | 8 = 0.13 (3) | punch_wear 34/34, feeder_starvation 2/2 |

Tuning set:

| Product | Golden | Test | Bad | Precision | Recall | False flag | By fault |
|---|---|---|---|---|---|---|---|
| MET850 | 34 | 130 | 33 | 0.87 | 1.00 | 5 = 0.05 (3) | sticking 1/1, punch_wear 31/31, feeder_starvation 1/1 |
| PARA500 | 34 | 131 | 33 | 0.92 | 1.00 | 3 = 0.03 (0) | punch_wear 33/33, feeder_starvation 2/2 |

## 4. Important tags (top 5 per machine, test set)

| Machine | Model AUC (later data) | Top 5 | Physically expected in top 5 |
|---|---|---|---|
| PRESS-01 | 0.987 | EjectionForce, MotorCurrent, MainForce, TabletWeight, PreForce | 5/5 |
| AHU-03 | 0.780 | FanSpeed, FilterDP, Airflow, Particles05, RoomDP | 5/5 |
| PUMP-07 | 0.987 | VibPeak, VibRMS, DischargePressure, BearingTemp, Flow | 4/5 |

Example reasons (test set):

- PRESS-01: EjectionForce is higher than normal around 31 of 93 events (typical +1.2 robust sd)
- PRESS-01: MotorCurrent looks normal around most events (moves with them in 26 of 93)
- PRESS-01: MainForce looks normal around most events (moves with them in 11 of 93)
- AHU-03: FanSpeed is higher than normal around 6 of 15 events (typical +0.5 robust sd)
- AHU-03: FilterDP is higher than normal around 5 of 15 events (typical +0.1 robust sd)
- AHU-03: Airflow looks normal around most events (moves with them in 3 of 15)
- PUMP-07: VibPeak is higher than normal around 6 of 6 events (typical +59.6 robust sd)
- PUMP-07: VibRMS is higher than normal around 6 of 6 events (typical +45.9 robust sd)
- PUMP-07: DischargePressure is lower than normal around 5 of 6 events (typical -3.8 robust sd)
## 5. What does not work well (read this before showing numbers to anyone)

- **AHU anomaly detection is weak on the test set**: precision 0.32, 1.9 false alarms/week and 5.6 % of time in a
  false alarm (tuning set: 0.50, 0.9/week, 0.1 %). Short particle bursts are found 5 of 9 times, humidifier failures
  1 of 3. Particle counts are noisy (Poisson) and the 7-day baseline does not follow every slow change. For room
  monitoring the plain limit alarms (EM alert/action limits) stay the primary tool; MSPC is a helper.
- **Isolation Forest is not better than MSPC** here: it misses press sticking (0/3) and most AHU events, and on the
  pump it keeps re-alarming during bearing wear (4.7 % time in alarm outside labelled faults). Use it as a second
  opinion only, never as the alarm source.
- **Bearing temperature alone misses bearing wear** (never reaches the 70 °C threshold before failure; only "watch").
  Vibration is the signal that works (warning 9-10 days before failure, RUL error within about 1 day).
- **Punch-wear RUL (fixed 29 Nov, second change)**: was 4.5-7 days too pessimistic. Causes found on the demo timeline:
  the load correction was additive while force scales with the product (a product change left a 15 % step), a
  product change was read as a part change, and start/stop minutes looked like spikes ("sensor suspect"). Now:
  log-log load correction, part changes found on the load-corrected signal and pinned to the hour, steady-running
  samples only. Error at the first warning now -0.2 to +3.2 days; first warning 11.5-16.5 days before failure.
- **Golden batch flags 13-14 % of clean batches on the test set** (3-5 % on the tuning set), mostly from lot-to-lot
  powder density (whole-batch force shift). Recall is 100 %, but "bad" includes punch wear from level 0.25, which is
  easy to see over a whole batch; feeder starvation and sticking batches are few (2-4 per product).
- **Importance reasons are weakest where events are mixed** (press: random minor stops + faults): the top tags are
  right (5/5 physically expected), but the reason often says "looks normal around most events" because the random
  stops have no precursor. Strongly correlated tags (fan speed and filter dP) share importance unevenly.
- **Training and test data come from the same simulator physics** (different random seeds and fault schedules).
  Real plant data has sensor faults, calibration shifts, manual interventions and product changes that are not here.
  The fit period was chosen with knowledge of the labels (as an engineer would pick a clean period). These numbers
  are an upper bound until the methods are checked on real plant data.

- **Remaining life (29 Nov change)**: the estimate is now the crossing of the current trend fit (the curve the screen
  draws), so number, range and chart agree; the status still uses the steadier of that and the median of the last
  fits. Effect on the held-out set: pump bearing error stays within ~0.1-1 day, AHU filter estimates became 1.3-2.4
  days SHORT (earlier: within 1 day), press punch wear 4.5-5.8 days short (fixed by the second change, below). Short = conservative: the
  recommendation comes early, not late.
- **Wear shapes (29 Nov, second change)**: three shapes are fitted (line, exponential, power from a start time); the
  remaining life is the middle crossing of those that fit about as well as the best, and the range is widened to
  cover them. Early in the wear they disagree by days, and the range says so. Before 10 % of the way to the
  threshold there is no estimate, only "at the current rate about N days" (exactly right for the filter, which clogs
  in a straight line; 20-60 % too long for bearings and punches, which speed up), and the recommendation is dated
  at 30 % of it. Tried and dropped: a "more than N days" lower bound from early fits (wrong about half the time) and
  a 5 % gate (gave 2.4 days for a filter 11 days from its limit).
- **AHU filter: range too narrow** on the demo timeline (estimates within 0.3 day, early side, but the range is only
  about +-0.1 day wide, so it rarely contains the real crossing); one false filter alert on the tuning set
  (0.09/week). Demo timeline evaluation (every 12 h, 48 days, two seeds): press 0.2 day median error, range holds
  the truth 37-38 of 42; pump 0.4 day, 20-21 of 26. The range reaches up to the time at the current rate (the
  longest a speeding-up wear can take): right after the filter passes 10 % the estimate is 2.6-4 days for about
  12 h (a slow rise then a faster one looks like speeding up), with the range up to the real 11 days.


## 6. Soft sensors (predicted lab result from process tags), press, simulated lab

Lab truth from sim/lab.py (DEMO physics: hardness follows the mean main compression force to the power 1.5 plus a
3.5 % batch granule effect the press does not measure and 2 % lab error; dissolution falls 0.45 % per 1 % of
extra hardness plus lot and lab noise). Features: running means of the 7 press process tags. PLS, components by
blocked 5-fold CV. Interval = 90 % conformal half-width from CV errors.

a. App check (what the model card shows): last 25 % of the tuning run held out.

| Product | Test | Batches train/test | Comp. | RMSE | Bias | R² | Skill vs average | 90 % interval ± | Inside | Spec call agrees | Out-of-spec caught | False out | Passed |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| MET850 | hardness | 162/54 | 2 | 5.82 | -0.30 | 0.64 | 0.40 | 9.36 | 91 % | 89 % | 3/8 | 1 | yes |
| MET850 | dissolution | 162/54 | 2 | 2.68 | -0.35 | 0.50 | 0.31 | 3.66 | 81 % | 98 % | 0/1 | 0 | yes |
| PARA500 | hardness | 164/54 | 1 | 4.35 | +0.43 | 0.62 | 0.38 | 6.60 | 89 % | 87 % | 4/9 | 2 | yes |
| PARA500 | dissolution | 164/54 | 1 | 2.52 | -0.44 | 0.54 | 0.33 | 3.89 | 87 % | 94 % | 0/3 | 0 | yes |

b. Separate simulated run (90 days, other seeds), model fitted on all tuning batches; c. same run, real time.

| Product | Test | Batches | RMSE | Bias | R² | Inside 90 % | Spec call agrees | Out-of-spec caught | False out | Caught / false when near counts | RMSE after 1 h / 2 h / 3 h | Inside after 1 h / 2 h / 3 h |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| MET850 | hardness | 162 | 5.74 | +0.80 | 0.64 | 90 % | 90 % | 5/18 | 3 | 17/18 / 52 | 6.51 / 6.49 / 6.43 | 88 % / 88 % / 88 % |
| MET850 | dissolution | 162 | 2.46 | +0.01 | 0.44 | 91 % | 98 % | 0/4 | 0 | 3/4 / 17 | 2.55 / 2.55 / 2.54 | 88 % / 90 % / 90 % |
| PARA500 | hardness | 163 | 3.92 | +0.41 | 0.71 | 93 % | 90 % | 10/25 | 1 | 24/25 / 60 | 5.19 / 4.41 / 4.14 | 90 % / 90 % / 91 % |
| PARA500 | dissolution | 163 | 2.39 | -0.53 | 0.55 | 90 % | 97 % | 0/5 | 0 | 5/5 / 20 | 2.71 / 2.54 / 2.52 | 88 % / 88 % / 89 % |

Run: `python -m ml.validate_soft --tune data/hist120 --test data/hist_test` (about 5 s). On a local copy of the demo
installation (45 days of demo history, about 80 batches per product, the app's own fit): hardness R² 0.77 (MET850) and
0.75 (PARA500), dissolution 0.70 (MET850) and 0.46 (PARA500, below 0.5: **did not pass, cannot be approved**).

What this means and what it does not:
- The relation in the simulated lab is simple and known (force -> hardness -> dissolution), so these numbers are an
  upper bound. A real plant needs real paired history (LIMS / TrueBatch), and a model per product; drift (new
  granule source, tooling) breaks a soft sensor: retrain under change control and approve again.
- About a third of the batch-to-batch hardness spread is the granule, which the press does not measure: no model of
  press tags can explain it. The interval says so (± 6.6 N for PARA500, ± 9.3 N for MET850).
- The point prediction catches only 5-10 of 18-25 out-of-spec hardness batches; counting "the interval reaches a
  spec limit" catches 17-24 of them but also flags 52-60 good ones. Dissolution is weaker (R² 0.44-0.55): it
  follows the unmeasured granule twice (through hardness and the lot). That is why a prediction outside spec is an
  early warning to test sooner, never a decision: the QC result decides (and nothing is published to other products).
- A batch outside the training range (T² or SPE over its 99 % limit) gets "not reliable" and no alert.
- Set points (turret speed, and the output that follows it) hardly move between batches of a product: they are left
  out of the model (a tiny spread would give them huge weights), and the first 3 running minutes after a stop are
  left out of the means (start-up ramp). Both were found on the live demo press, not in the simulated history.
- Approval is refused below held-out R² 0.5 or below 75 % of held-out batches inside the 90 % interval.
