/**
 * Lab vocabulary that a general English list lacks: units, acronyms and the
 * words of wet-lab, microbiology and molecular-biology notes. Written from
 * general domain knowledge (protocols, reagent sheets, assay names), kept
 * broad on purpose so it covers notes it has never seen.
 */

/**
 * Units in their canonical spelling, roughly most common in lab notes first:
 * the order is a prior (rarer units need a better fit), and when two readings
 * fit the ink equally well (µm and µM differ only in case) the earlier one
 * wins. µ is the micro sign (U+00B5), what keyboards type.
 */
export const UNITS = (
	"µL mL min h °C µM ng µg mg g mM nM s L M rpm xg ×g sec hr hrs d bp kb % " +
	"U CFU cfu nm µm mm cm m µmol nmol mmol mol pmol pM fM pg fg kg nL pL ms wk °F K rcf " +
	"kbp Mb nt aa Da kDa IU PFU V mV kV mA A W kW Hz kHz MHz Pa kPa psi bar atm " +
	"ppm ppb Gy cGy cells copies reads " +
	// concentrations written as one unit (last, so they do not push the simple units down the list)
	"µg/mL mg/mL ng/µL ng/mL µg/µL mg/L g/L CFU/mL copies/mL cells/mL IU/mL U/mL mg/kg"
).split(" ");

/**
 * What each unit measures, by its base (the unit without an SI prefix: µL is
 * micro + L). The word correction never turns a unit into one that measures
 * something else (µg/mL is no U/mL), and when two readings of a unit differ in
 * what they measure or in prefix, it leaves the unit as the model spelled it.
 */
export const UNIT_BASES: Record<string, string> = {
	L: "volume", g: "mass", M: "molarity", mol: "amount", m: "length",
	s: "time", sec: "time", min: "time", h: "time", hr: "time", hrs: "time", d: "time", wk: "time",
	"°C": "temperature", "°F": "temperature", K: "temperature",
	U: "activity", IU: "activity", CFU: "count", cfu: "count", PFU: "count", copies: "count", cells: "count", reads: "count",
	bp: "length of sequence", kb: "length of sequence", kbp: "length of sequence", Mb: "length of sequence", nt: "length of sequence", aa: "length of sequence",
	Da: "molecular mass", kDa: "molecular mass", rpm: "speed", xg: "force", "×g": "force", rcf: "force",
	V: "voltage", A: "current", W: "power", Hz: "frequency", MHz: "frequency", Pa: "pressure", psi: "pressure", bar: "pressure", atm: "pressure",
	"%": "fraction", ppm: "fraction", ppb: "fraction", Gy: "dose",
};

/** Drug abbreviations, for telling a susceptibility call written after one (INH s is INH S) from a unit. */
export const DRUGS = (
	"INH RIF RMP RFB EMB PZA STR SM AMK AMI KAN KM CAP CM MFX MXF LFX LVX OFX OFL CIP GAT BDQ DLM PMD LZD CFZ CLO " +
	"ETO ETH PTO PAS CS TRD IPM MPM AMX CLV AMC MEM ERY CLR AZM TET DOX CHL VAN GEN TOB COL TMP SMX SXT"
).split(" ");

/** Acronyms and mixed-case terms, in the case they are written. */
export const LAB_TERMS = (
	// nucleic acids and amplification
	"DNA RNA cDNA gDNA mRNA rRNA tRNA crRNA sgRNA gRNA siRNA miRNA dsDNA ssDNA dsRNA ssRNA mtDNA " +
	"dNTP dNTPs ddNTP NTP ATP GTP CTP TTP UTP ADP AMP NAD NADH NADPH FAD " +
	// (no dPCR: an unsure first letter before "PCR" is read as qPCR, see termReadings in correct.ts)
	"PCR qPCR RT-PCR RT-qPCR ddPCR LAMP RPA NASBA TMA HDA SDA RCA CRISPR Cas Cas9 Cas12 Cas12a Cas13 Cas13a " +
	"16S 23S 18S 28S " +
	"SHERLOCK DETECTR FISH ELISA ELISpot IGRA TST LFA LAM ICT RDT POC POCT IVD " +
	"Ct Cq Tm Ta ΔCt ΔΔCt RFU RLU OD OD600 OD595 LoD LOD LoQ LOQ CV SD SE SEM CI IQR " +
	"SNP SNPs SNV SNVs indel indels WGS NGS ONT MinION GridION MiSeq NextSeq HiSeq NovaSeq iSeq Illumina Nanopore PacBio " +
	"FASTQ FASTA BAM SAM VCF BED GFF GTF ORF ORFs UTR CDS GC AT TSS " +
	"MIC MICs MBC MLC MDK ECOFF AST DST pDST gDST CC CB " +
	// microbiology and TB
	"TB MTB Mtb MTBC NTM MAC MDR XDR RR TB-RR MDR-TB XDR-TB RIF-R INH-R HIV AIDS COVID SARS SARS-CoV-2 HPV HBV HCV " +
	"MGIT BACTEC LJ MODS REMA MTT XTT MABA TEMA BSL BSL2 BSL3 BSC PPE HEPA UV LED " +
	"INH RIF RMP RFB EMB PZA STR SM AMK AMI KAN KM CAP CM MFX MXF LFX LVX OFX OFL CIP GAT BDQ DLM PMD LZD CFZ CLO " +
	"ETO ETH PTO PAS CS TRD IPM MPM AMX CLV AMC MEM ERY CLR AZM TET DOX CHL VAN GEN TOB COL TMP SMX SXT " +
	"AFB ZN SSM LED-FM FM CXR BAL CSF EPTB PTB " +
	// TB targets and resistance genes (names with digits are never read as numbers: IS6110 is no 156110)
	"IS6110 IS1081 MPT64 MPB64 ESAT-6 ESAT6 CFP-10 CFP10 Ag85A Ag85B Ag85C MTB/RIF " +
	"katG inhA rpoB embA embB embC gyrA gyrB pncA rrs eis tlyA ethA ahpC fabG1 atpE mmpR5 Rv0678 pepQ rplC esxA esxB " +
	// susceptibility calls (S, R, I), so a call after an MIC is not read as seconds or a digit
	"S R I " +
	// dates and times
	"Jan Feb Mar Apr May Jun Jul Aug Sep Sept Oct Nov Dec Mon Tue Tues Wed Thu Thur Thurs Fri Sat Sun AM PM " +
	// media, buffers and reagents
	"PBS PBST TBS TBST TE TAE TBE TBS-T SDS SDS-PAGE PAGE EDTA EGTA DTT BSA FBS FCS HEPES MOPS MES CAPS PIPES " +
	"Tris Tris-HCl HCl NaCl NaOH KCl KOH MgCl2 MgSO4 CaCl2 NH4Cl NaHCO3 H2O H2O2 DMSO DMF EtOH MeOH IPA EtBr DAPI FITC GFP RFP YFP " +
	"LB LBA TSB TSA BHI MHB MHA CAMHB 7H9 7H10 7H11 OADC ADC LJ BCG " +
	"RNase DNase RNaseA RNaseH Taq Pfu Bst Phusion Q5 SYBR TaqMan FAM HEX VIC ROX JOE TAMRA BHQ MGB Cy3 Cy5 " +
	// lab admin and equipment
	"ID IDs NC PC NTC QC QA SOP SOPs IQC EQA PT LIMS ELN GLP GMP ISO CAP CLIA " +
	"PI PIs QIAGEN Qiagen Qubit NanoDrop TapeStation Bioanalyzer QuantStudio LightCycler GeneXpert Xpert Ultra Truenat MTBDRplus MTBDRsl " +
	"pH pKa RT RH"
).split(" ");

/** Lower-case lab words (with their common inflections). */
export const LAB_WORDS = (
	// handling and prep
	"aliquot aliquots aliquoted aliquoting pipette pipettes pipetted pipetting pipettor pipettors micropipette tip tips " +
	"vortex vortexed vortexing vortexes centrifuge centrifuged centrifuging centrifugation microcentrifuge minifuge " +
	"resuspend resuspended resuspending resuspension sonicate sonicated sonicating sonication homogenize homogenized homogenizer homogenate " +
	"lyse lysed lysing lysis lysate lysates lysozyme elute eluted eluting elution eluate eluates eluent " +
	"autoclave autoclaved autoclaving sterile sterilize sterilized sterility decontaminate decontaminated decontamination " +
	"inoculate inoculated inoculating inoculation inoculum inocula subculture subcultured subculturing passage passaged " +
	"streak streaked streaking spread spreader titrate titrated titration titer titers titre titres " +
	"quantify quantified quantification quantitation normalize normalized normalization dilute diluted diluting dilution dilutions diluent " +
	"supernatant supernatants pellet pellets pelleted pelleting decant decanted aspirate aspirated aspirating aspiration dispense dispensed " +
	"precipitate precipitated precipitation purify purified purification extract extracted extraction extractions " +
	"amplify amplified amplifying amplification amplicon amplicons denature denatured denaturing denaturation anneal annealed annealing " +
	"extension elongation hybridize hybridized hybridization ligate ligated ligation ligase digest digested digestion " +
	"transform transformed transformation transfect transfected transfection electroporate electroporated electroporation " +
	"clone cloned cloning subclone plasmid plasmids vector vectors insert inserts miniprep minipreps midiprep maxiprep " +
	"sequence sequenced sequencing sequencer reads coverage alignment aligned assemble assembled assembly contig contigs " +
	"barcode barcodes barcoded barcoding multiplex multiplexed singleplex duplex triplex " +
	"stain stained staining destain counterstain microscopy microscope micrograph smear smears fixed fixation fixative " +
	"incubate incubated incubating incubation incubator incubators shaker shaking rotator rocker heatblock thermomixer " +
	"thaw thawed thawing freeze frozen freezer refrigerate refrigerated fridge cryovial cryovials cryotube cryotubes " +
	"vial vials tube tubes microtube microtubes eppendorf falcon flask flasks beaker beakers cylinder cuvette cuvettes " +
	"plate plates plated plating microplate microplates well wells column columns row rows rack racks reservoir trough " +
	"slide slides coverslip coverslips loop loops swab swabs syringe syringes needle needles filter filtered filtering filtration " +
	"bead beads beading magnetic magnet spin spun spinning vacuum manifold " +
	"hood cabinet biosafety thermocycler cycler spectrophotometer fluorometer luminometer nanodrop qubit " +
	"reagent reagents buffer buffers solution solutions stock stocks working mastermix premix primer primers probe probes " +
	"template templates polymerase transcriptase nuclease nucleases endonuclease exonuclease protease proteinase kinase phosphatase " +
	"enzyme enzymes substrate substrates inhibitor inhibitors inhibition activator cofactor " +
	"agar agarose broth media medium supplement supplemented glycerol glucose sucrose dextrose tween triton saponin " +
	"ethanol methanol isopropanol chloroform phenol guanidine thiocyanate formaldehyde paraformaldehyde formalin " +
	"bleach hypochlorite peroxide detergent surfactant resazurin alamar tetrazolium nitrocellulose " +
	"ladder marker markers dye dyes loading gel gels electrophoresis band bands smear smearing lane lanes well " +
	"control controls blank blanks standard standards calibrator calibrators calibration curve curves " +
	"threshold baseline melt melting efficiency slope intercept replicate replicates replicated triplicate triplicates " +
	"duplicate duplicates quadruplicate serial serially fold twofold tenfold " +
	"concentration concentrations concentrated volume volumes final initial yield yields recovery purity integrity " +
	"absorbance fluorescence fluorescent luminescence turbidity turbid opacity viability viable nonviable " +
	// samples and biology
	"sample samples sampled sampling specimen specimens sputum sputa saliva serum sera plasma blood urine stool feces faeces " +
	"tissue tissues biopsy biopsies aspirate aspirates lavage effusion fluid fluids swab nasopharyngeal oropharyngeal " +
	"culture cultures cultured culturing colony colonies isolate isolates isolated isolation strain strains clade lineage lineages " +
	"bacteria bacterium bacterial bacilli bacillus mycobacteria mycobacterium mycobacterial tuberculosis tubercle " +
	"microbe microbes microbial pathogen pathogens pathogenic virulence virulent avirulent commensal contaminant contaminants contaminated contamination " +
	"biofilm biofilms spore spores sporulation fungal fungi fungus yeast yeasts mold mould phage phages virus viral " +
	"gram positive negative positives negatives positivity negativity indeterminate invalid valid equivocal inconclusive " +
	"susceptible susceptibility resistant resistance resistances heteroresistance heteroresistant tolerant tolerance persister persisters " +
	"mutation mutations mutant mutants mutated wildtype genotype genotypes genotypic genotyping phenotype phenotypes phenotypic " +
	"gene genes genome genomes genomic genomics chromosome chromosomal locus loci allele alleles variant variants codon codons " +
	"promoter operon transcript transcripts transcription translation expression expressed overexpression knockout knockdown " +
	"protein proteins peptide peptides antibody antibodies antigen antigens epitope assay assays immunoassay " +
	"cell cells cellular lysis apoptosis macrophage macrophages monocytes lymphocytes neutrophils cytokine cytokines " +
	"growth grew grown doubling lag log stationary exponential inhibition inhibitory bactericidal bacteriostatic " +
	"sensitivity specificity accuracy precision reproducibility repeatability limit detection detected undetected detectable " +
	"diagnostic diagnostics diagnosis prognosis patient patients participant participants cohort enrolment enrollment consent " +
	// drugs
	"antibiotic antibiotics antimicrobial antimicrobials drug drugs dose doses dosing regimen regimens " +
	"isoniazid rifampicin rifampin rifabutin rifapentine ethambutol pyrazinamide streptomycin amikacin kanamycin capreomycin " +
	"moxifloxacin levofloxacin ofloxacin ciprofloxacin gatifloxacin fluoroquinolone fluoroquinolones bedaquiline delamanid pretomanid " +
	"linezolid clofazimine ethionamide prothionamide cycloserine terizidone imipenem meropenem amoxicillin clavulanate " +
	"ampicillin penicillin vancomycin gentamicin tobramycin tetracycline doxycycline chloramphenicol erythromycin " +
	"clarithromycin azithromycin rifamycin colistin trimethoprim sulfamethoxazole hygromycin zeocin carbenicillin kanamycin " +
	// data
	"data dataset datasets result results ratio ratios mean median average range outlier outliers spreadsheet protocol protocols " +
	"run runs batch batches plate experiment experiments experimental pilot repeat repeated repeats rerun reran " +
	"labelled labeled labelling labeling label labels pos neg ok pm"
).split(" ");

/**
 * Note-taking abbreviations, so a correct reading of one is not taken for a
 * sample ID or a number ("vol" is no V01, "Ab" no A6). They are rarer than the
 * words above and often one letter off a common word, so they only hold their
 * own reading; a common word the ink fits nearly as well still wins.
 */
export const ABBREVIATIONS = (
	"vol vols sol soln obs conc concs approx avg std max rxn rxns ctrl ctrls fwd dil mut vs etc expt " +
	"Ab Abs Ag mAb IgG IgM Dx Rx Tx"
).split(" ");
