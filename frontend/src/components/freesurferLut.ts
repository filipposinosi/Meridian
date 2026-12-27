// Canonical subset of FreeSurfer's official FreeSurferColorLUT.txt
// (ids 0-255 core aseg + 1000-4999 ctx/wm parcellation bands).
// Names and RGB values are verbatim from the LUT.
export interface FsLutEntry { name: string; rgb: [number, number, number] }

const FS_LUT_RAW = `
0|Unknown|0|0|0
1|Left-Cerebral-Exterior|70|130|180
2|Left-Cerebral-White-Matter|245|245|245
3|Left-Cerebral-Cortex|205|62|78
4|Left-Lateral-Ventricle|120|18|134
5|Left-Inf-Lat-Vent|196|58|250
6|Left-Cerebellum-Exterior|0|148|0
7|Left-Cerebellum-White-Matter|220|248|164
8|Left-Cerebellum-Cortex|230|148|34
9|Left-Thalamus-unused|0|118|14
10|Left-Thalamus|0|118|14
11|Left-Caudate|122|186|220
12|Left-Putamen|236|13|176
13|Left-Pallidum|12|48|255
14|3rd-Ventricle|204|182|142
15|4th-Ventricle|42|204|164
16|Brain-Stem|119|159|176
17|Left-Hippocampus|220|216|20
18|Left-Amygdala|103|255|255
19|Left-Insula|80|196|98
20|Left-Operculum|60|58|210
21|Line-1|60|58|210
22|Line-2|60|58|210
23|Line-3|60|58|210
24|CSF|60|60|60
25|Left-Lesion|255|165|0
26|Left-Accumbens-area|255|165|0
27|Left-Substancia-Nigra|0|255|127
28|Left-VentralDC|145|42|42
29|Left-undetermined|135|206|235
30|Left-vessel|160|32|240
31|Left-choroid-plexus|0|200|200
32|Left-F3orb|100|50|100
33|Left-aOg|122|135|50
34|Left-WMCrowns|225|225|255
35|Left-mOg|51|50|135
36|Left-pOg|74|155|60
37|Left-Stellate|120|62|43
38|Left-Porg|74|155|60
39|Left-Aorg|122|135|50
40|Right-Cerebral-Exterior|70|130|180
41|Right-Cerebral-White-Matter|245|245|245
42|Right-Cerebral-Cortex|205|62|78
43|Right-Lateral-Ventricle|120|18|134
44|Right-Inf-Lat-Vent|196|58|250
45|Right-Cerebellum-Exterior|0|148|0
46|Right-Cerebellum-White-Matter|220|248|164
47|Right-Cerebellum-Cortex|230|148|34
48|Right-Thalamus-unused|0|118|14
49|Right-Thalamus|0|118|14
50|Right-Caudate|122|186|220
51|Right-Putamen|236|13|176
52|Right-Pallidum|13|48|255
53|Right-Hippocampus|220|216|20
54|Right-Amygdala|103|255|255
55|Right-Insula|80|196|98
56|Right-Operculum|60|58|210
57|Right-Lesion|255|165|0
58|Right-Accumbens-area|255|165|0
59|Right-Substancia-Nigra|0|255|127
60|Right-VentralDC|165|42|42
61|Right-undetermined|135|206|235
62|Right-vessel|160|32|240
63|Right-choroid-plexus|0|200|221
64|Right-F3orb|100|50|100
65|Right-lOg|135|50|74
66|Right-WMCrowns|215|215|255
67|Right-mOg|51|50|135
68|Right-pOg|74|155|60
69|Right-Stellate|120|62|43
70|Right-Porg|74|155|60
71|Right-Aorg|122|135|50
72|5th-Ventricle|120|190|150
73|Left-Interior|122|135|50
74|Right-Interior|122|135|50
75|Left-Locus-Coeruleus|91|97|255
76|Right-Locus-Coeruleus|0|7|218
77|WM-hypointensities|200|70|255
78|Left-WM-hypointensities|255|148|10
79|Right-WM-hypointensities|255|148|10
80|non-WM-hypointensities|164|108|226
81|Left-non-WM-hypointensities|164|108|226
82|Right-non-WM-hypointensities|164|108|226
83|Left-F1|255|218|185
84|Right-F1|255|218|185
85|Optic-Chiasm|234|169|30
86|Left_future_WMSA|200|120|255
87|Right_future_WMSA|200|121|255
88|future_WMSA|200|122|255
96|Left-Amygdala-Anterior|205|10|125
97|Right-Amygdala-Anterior|205|10|125
98|Dura|160|32|240
99|Lesion|255|165|0
100|Left-wm-intensity-abnormality|124|140|178
101|Left-caudate-intensity-abnormality|125|140|178
102|Left-putamen-intensity-abnormality|126|140|178
103|Left-accumbens-intensity-abnormality|127|140|178
104|Left-pallidum-intensity-abnormality|124|141|178
105|Left-amygdala-intensity-abnormality|124|142|178
106|Left-hippocampus-intensity-abnormality|124|143|178
107|Left-thalamus-intensity-abnormality|124|144|178
108|Left-VDC-intensity-abnormality|124|140|179
109|Right-wm-intensity-abnormality|124|140|178
110|Right-caudate-intensity-abnormality|125|140|178
111|Right-putamen-intensity-abnormality|126|140|178
112|Right-accumbens-intensity-abnormality|127|140|178
113|Right-pallidum-intensity-abnormality|124|141|178
114|Right-amygdala-intensity-abnormality|124|142|178
116|Right-thalamus-intensity-abnormality|124|144|178
117|Right-VDC-intensity-abnormality|124|140|179
118|Epidermis|255|20|147
119|Conn-Tissue|205|179|139
120|SC-Fat-Muscle|238|238|209
121|Cranium|200|200|200
122|CSF-SA|74|255|74
123|Muscle|238|0|0
124|Ear|0|0|139
125|Adipose|173|255|47
126|Spinal-Cord|133|203|229
127|Soft-Tissue|26|237|57
128|Nerve|34|139|34
129|Bone|30|144|255
130|AirCavity|196|160|128
131|Orbital-Fat|238|59|59
132|Tongue|221|39|200
133|Nasal-Structures|238|174|238
134|Globe|255|0|0
135|Teeth|72|61|139
136|Left-Caudate-Putamen|21|39|132
137|Right-Caudate-Putamen|21|39|132
138|Left-Claustrum|65|135|20
139|Right-Claustrum|65|135|20
140|Cornea|134|4|160
142|Diploe|221|226|68
143|Vitreous-Humor|255|255|254
144|Lens|52|209|226
145|Aqueous-Humor|239|160|223
146|Outer-Table|70|130|180
147|Inner-Table|70|130|181
148|Periosteum|139|121|94
149|Endosteum|224|224|224
150|R-C-S|255|0|0
151|Iris|205|205|0
152|SC-Adipose-Muscle|238|238|209
153|SC-Tissue|139|121|94
154|Orbital-Adipose|238|59|59
155|Left-IntCapsule-Ant|238|59|59
156|Right-IntCapsule-Ant|238|59|59
157|Left-IntCapsule-Pos|62|10|205
158|Right-IntCapsule-Pos|62|10|205
159|Left-Cerebral-WM-unmyelinated|0|118|14
160|Right-Cerebral-WM-unmyelinated|0|118|14
161|Left-Cerebral-WM-myelinated|220|216|21
162|Right-Cerebral-WM-myelinated|220|216|21
163|Left-Subcortical-Gray-Matter|122|186|220
164|Right-Subcortical-Gray-Matter|122|186|220
165|Skull|120|120|120
166|Posterior-fossa|14|48|255
167|Scalp|166|42|42
168|Hematoma|121|18|134
169|Left-Basal-Ganglia|236|13|127
170|brainstem|119|159|176
171|DCG|119|0|176
172|Vermis|119|100|176
173|Midbrain|242|104|76
174|Pons|206|195|58
175|Medulla|119|159|176
176|Right-Basal-Ganglia|236|13|126
177|Vermis-White-Matter|119|50|176
178|SCP|142|182|0
179|Floculus|19|100|176
180|Left-Cortical-Dysplasia|73|61|139
181|Right-Cortical-Dysplasia|73|62|139
182|CblumNodulus|10|100|176
183|Left-Vermis-Area|119|100|176
184|Right-Vermis-Area|100|119|176
192|Corpus_Callosum|170|255|255
193|Left-hippocampal_fissure|0|196|255
194|Left-CADG-head|255|164|164
195|Left-subiculum|196|196|0
196|Left-fimbria|0|100|255
197|Right-hippocampal_fissure|128|196|164
198|Right-CADG-head|0|126|75
199|Right-subiculum|128|96|64
200|Right-fimbria|0|50|128
201|alveus|255|204|153
202|perforant_pathway|255|128|128
203|parasubiculum|175|175|75
204|presubiculum|64|0|64
205|subiculum|0|0|255
206|CA1|255|0|0
207|CA2|128|128|255
208|CA3|0|128|0
209|CA4|196|160|128
210|GC-DG|32|200|255
211|HATA|128|255|128
212|fimbria|204|153|204
213|lateral_ventricle|121|17|136
214|molecular_layer_HP|128|0|0
215|hippocampal_fissure|128|32|255
216|entorhinal_cortex|255|204|102
217|molecular_layer_subiculum|128|128|128
218|Amygdala|104|255|255
219|Cerebral_White_Matter|0|226|0
220|Cerebral_Cortex|205|63|78
221|Inf_Lat_Vent|197|58|250
222|Perirhinal|33|150|250
223|Cerebral_White_Matter_Edge|226|0|0
224|Background|100|100|100
225|Ectorhinal|197|150|250
226|HP_tail|170|170|255
227|Polymorphic-Layer|128|255|128
228|Intracellular-Space|204|153|204
229|molecular_layer_DG|168|0|0
230|Prosubiculum|252|132|8
231|HP_body|0|255|0
232|HP_head|255|0|0
233|presubiculum-head|32|0|32
234|presubiculum-body|64|0|64
235|subiculum-head|0|0|175
236|subiculum-body|0|0|255
237|CA1-head|175|75|75
238|CA1-body|255|0|0
239|CA3-head|0|80|0
240|CA3-body|0|128|0
241|CA4-head|120|90|50
242|CA4-body|196|160|128
243|GC-ML-DG-head|75|125|175
244|GC-ML-DG-body|32|200|255
245|molecular_layer_HP-head|100|25|25
246|molecular_layer_HP-body|128|0|0
247|FreezeSurface|10|100|100
248|Gyrus_Fasciolaris|0|93|0
249|Fasciola_Cinerea|80|255|235
250|Fornix|255|42|250
251|CC_Posterior|0|0|64
252|CC_Mid_Posterior|0|0|112
253|CC_Central|0|0|160
254|CC_Mid_Anterior|0|0|208
255|CC_Anterior|0|0|255
1000|ctx-lh-unknown|25|5|25
1001|ctx-lh-bankssts|25|100|40
1002|ctx-lh-caudalanteriorcingulate|125|100|160
1003|ctx-lh-caudalmiddlefrontal|100|25|0
1004|ctx-lh-corpuscallosum|120|70|50
1005|ctx-lh-cuneus|220|20|100
1006|ctx-lh-entorhinal|220|20|10
1007|ctx-lh-fusiform|180|220|140
1008|ctx-lh-inferiorparietal|220|60|220
1009|ctx-lh-inferiortemporal|180|40|120
1010|ctx-lh-isthmuscingulate|140|20|140
1011|ctx-lh-lateraloccipital|20|30|140
1012|ctx-lh-lateralorbitofrontal|35|75|50
1013|ctx-lh-lingual|225|140|140
1014|ctx-lh-medialorbitofrontal|200|35|75
1015|ctx-lh-middletemporal|160|100|50
1016|ctx-lh-parahippocampal|20|220|60
1017|ctx-lh-paracentral|60|220|60
1018|ctx-lh-parsopercularis|220|180|140
1019|ctx-lh-parsorbitalis|20|100|50
1020|ctx-lh-parstriangularis|220|60|20
1021|ctx-lh-pericalcarine|120|100|60
1022|ctx-lh-postcentral|220|20|20
1023|ctx-lh-posteriorcingulate|220|180|220
1024|ctx-lh-precentral|60|20|220
1025|ctx-lh-precuneus|160|140|180
1026|ctx-lh-rostralanteriorcingulate|80|20|140
1027|ctx-lh-rostralmiddlefrontal|75|50|125
1028|ctx-lh-superiorfrontal|20|220|160
1029|ctx-lh-superiorparietal|20|180|140
1030|ctx-lh-superiortemporal|140|220|220
1031|ctx-lh-supramarginal|80|160|20
1032|ctx-lh-frontalpole|100|0|100
1033|ctx-lh-temporalpole|70|70|70
1034|ctx-lh-transversetemporal|150|150|200
1035|ctx-lh-insula|255|192|32
1100|ctx-lh-Unknown|0|0|0
1101|ctx-lh-Corpus_callosum|50|50|50
1102|ctx-lh-G_and_S_Insula_ONLY_AVERAGE|180|20|30
1103|ctx-lh-G_cingulate-Isthmus|60|25|25
1104|ctx-lh-G_cingulate-Main_part|25|60|60
1105|ctx-lh-G_cuneus|180|20|20
1106|ctx-lh-G_frontal_inf-Opercular_part|220|20|100
1107|ctx-lh-G_frontal_inf-Orbital_part|140|60|60
1108|ctx-lh-G_frontal_inf-Triangular_part|180|220|140
1109|ctx-lh-G_frontal_middle|140|100|180
1110|ctx-lh-G_frontal_superior|180|20|140
1111|ctx-lh-G_frontomarginal|140|20|140
1112|ctx-lh-G_insular_long|21|10|10
1113|ctx-lh-G_insular_short|225|140|140
1114|ctx-lh-G_and_S_occipital_inferior|23|60|180
1115|ctx-lh-G_occipital_middle|180|60|180
1116|ctx-lh-G_occipital_superior|20|220|60
1117|ctx-lh-G_occipit-temp_lat-Or_fusiform|60|20|140
1118|ctx-lh-G_occipit-temp_med-Lingual_part|220|180|140
1119|ctx-lh-G_occipit-temp_med-Parahippocampal_part|65|100|20
1120|ctx-lh-G_orbital|220|60|20
1121|ctx-lh-G_paracentral|60|100|60
1122|ctx-lh-G_parietal_inferior-Angular_part|20|60|220
1123|ctx-lh-G_parietal_inferior-Supramarginal_part|100|100|60
1124|ctx-lh-G_parietal_superior|220|180|220
1125|ctx-lh-G_postcentral|20|180|140
1126|ctx-lh-G_precentral|60|140|180
1127|ctx-lh-G_precuneus|25|20|140
1128|ctx-lh-G_rectus|20|60|100
1129|ctx-lh-G_subcallosal|60|220|20
1130|ctx-lh-G_subcentral|60|20|220
1131|ctx-lh-G_temporal_inferior|220|220|100
1132|ctx-lh-G_temporal_middle|180|60|60
1133|ctx-lh-G_temp_sup-G_temp_transv_and_interm_S|60|60|220
1134|ctx-lh-G_temp_sup-Lateral_aspect|220|60|220
1135|ctx-lh-G_temp_sup-Planum_polare|65|220|60
1136|ctx-lh-G_temp_sup-Planum_tempolare|25|140|20
1137|ctx-lh-G_and_S_transverse_frontopolar|13|0|250
1138|ctx-lh-Lat_Fissure-ant_sgt-ramus_horizontal|61|20|220
1139|ctx-lh-Lat_Fissure-ant_sgt-ramus_vertical|61|20|60
1140|ctx-lh-Lat_Fissure-post_sgt|61|60|100
1141|ctx-lh-Medial_wall|25|25|25
1142|ctx-lh-Pole_occipital|140|20|60
1143|ctx-lh-Pole_temporal|220|180|20
1144|ctx-lh-S_calcarine|63|180|180
1145|ctx-lh-S_central|221|20|10
1146|ctx-lh-S_central_insula|21|220|20
1148|ctx-lh-S_cingulate-Marginalis_part|221|20|100
1149|ctx-lh-S_circular_insula_anterior|221|60|140
1150|ctx-lh-S_circular_insula_inferior|221|20|220
1151|ctx-lh-S_circular_insula_superior|61|220|220
1152|ctx-lh-S_collateral_transverse_ant|100|200|200
1153|ctx-lh-S_collateral_transverse_post|10|200|200
1154|ctx-lh-S_frontal_inferior|221|220|20
1155|ctx-lh-S_frontal_middle|141|20|100
1156|ctx-lh-S_frontal_superior|61|220|100
1157|ctx-lh-S_frontomarginal|21|220|60
1158|ctx-lh-S_intermedius_primus-Jensen|141|60|20
1159|ctx-lh-S_intraparietal-and_Parietal_transverse|143|20|220
1160|ctx-lh-S_occipital_anterior|61|20|180
1161|ctx-lh-S_occipital_middle_and_Lunatus|101|60|220
1162|ctx-lh-S_occipital_superior_and_transversalis|21|20|140
1163|ctx-lh-S_occipito-temporal_lateral|221|140|20
1165|ctx-lh-S_orbital-H_shapped|101|20|20
1166|ctx-lh-S_orbital_lateral|221|100|20
1167|ctx-lh-S_orbital_medial-Or_olfactory|181|200|20
1168|ctx-lh-S_paracentral|21|180|140
1169|ctx-lh-S_parieto_occipital|101|100|180
1170|ctx-lh-S_pericallosal|181|220|20
1171|ctx-lh-S_postcentral|21|140|200
1172|ctx-lh-S_precentral-Inferior-part|21|20|240
1173|ctx-lh-S_precentral-Superior-part|21|20|200
1174|ctx-lh-S_subcentral_ant|61|180|60
1175|ctx-lh-S_subcentral_post|61|180|250
1176|ctx-lh-S_suborbital|21|20|60
1177|ctx-lh-S_subparietal|101|60|60
1178|ctx-lh-S_supracingulate|21|220|220
1179|ctx-lh-S_temporal_inferior|21|180|180
1180|ctx-lh-S_temporal_superior|223|220|60
1181|ctx-lh-S_temporal_transverse|221|60|60
1200|ctx-lh-G_cingulate-caudal_ACC|25|60|61
1201|ctx-lh-G_cingulate-rostral_ACC|25|90|60
1202|ctx-lh-G_cingulate-posterior|25|120|60
1205|ctx-lh-S_cingulate-caudal_ACC|25|150|60
1206|ctx-lh-S_cingulate-rostral_ACC|25|180|60
1207|ctx-lh-S_cingulate-posterior|25|210|60
1210|ctx-lh-S_pericallosal-caudal|25|150|90
1211|ctx-lh-S_pericallosal-rostral|25|180|90
1212|ctx-lh-S_pericallosal-posterior|25|210|90
1301|ctx-lh-frontal-lobe|25|100|40
1303|ctx-lh-cingulate-lobe|100|25|0
1304|ctx-lh-occipital-lobe|120|70|50
1305|ctx-lh-temporal-lobe|220|20|100
1306|ctx-lh-parietal-lobe|220|20|10
1307|ctx-lh-insula-lobe|255|192|32
2000|ctx-rh-unknown|25|5|25
2001|ctx-rh-bankssts|25|100|40
2002|ctx-rh-caudalanteriorcingulate|125|100|160
2003|ctx-rh-caudalmiddlefrontal|100|25|0
2004|ctx-rh-corpuscallosum|120|70|50
2005|ctx-rh-cuneus|220|20|100
2006|ctx-rh-entorhinal|220|20|10
2007|ctx-rh-fusiform|180|220|140
2008|ctx-rh-inferiorparietal|220|60|220
2009|ctx-rh-inferiortemporal|180|40|120
2010|ctx-rh-isthmuscingulate|140|20|140
2011|ctx-rh-lateraloccipital|20|30|140
2012|ctx-rh-lateralorbitofrontal|35|75|50
2013|ctx-rh-lingual|225|140|140
2014|ctx-rh-medialorbitofrontal|200|35|75
2015|ctx-rh-middletemporal|160|100|50
2016|ctx-rh-parahippocampal|20|220|60
2017|ctx-rh-paracentral|60|220|60
2018|ctx-rh-parsopercularis|220|180|140
2019|ctx-rh-parsorbitalis|20|100|50
2020|ctx-rh-parstriangularis|220|60|20
2021|ctx-rh-pericalcarine|120|100|60
2022|ctx-rh-postcentral|220|20|20
2023|ctx-rh-posteriorcingulate|220|180|220
2024|ctx-rh-precentral|60|20|220
2025|ctx-rh-precuneus|160|140|180
2026|ctx-rh-rostralanteriorcingulate|80|20|140
2027|ctx-rh-rostralmiddlefrontal|75|50|125
2028|ctx-rh-superiorfrontal|20|220|160
2029|ctx-rh-superiorparietal|20|180|140
2030|ctx-rh-superiortemporal|140|220|220
2031|ctx-rh-supramarginal|80|160|20
2032|ctx-rh-frontalpole|100|0|100
2033|ctx-rh-temporalpole|70|70|70
2034|ctx-rh-transversetemporal|150|150|200
2035|ctx-rh-insula|255|192|32
2100|ctx-rh-Unknown|0|0|0
2101|ctx-rh-Corpus_callosum|50|50|50
2102|ctx-rh-G_and_S_Insula_ONLY_AVERAGE|180|20|30
2103|ctx-rh-G_cingulate-Isthmus|60|25|25
2104|ctx-rh-G_cingulate-Main_part|25|60|60
2105|ctx-rh-G_cuneus|180|20|20
2106|ctx-rh-G_frontal_inf-Opercular_part|220|20|100
2107|ctx-rh-G_frontal_inf-Orbital_part|140|60|60
2108|ctx-rh-G_frontal_inf-Triangular_part|180|220|140
2109|ctx-rh-G_frontal_middle|140|100|180
2110|ctx-rh-G_frontal_superior|180|20|140
2111|ctx-rh-G_frontomarginal|140|20|140
2112|ctx-rh-G_insular_long|21|10|10
2113|ctx-rh-G_insular_short|225|140|140
2114|ctx-rh-G_and_S_occipital_inferior|23|60|180
2115|ctx-rh-G_occipital_middle|180|60|180
2116|ctx-rh-G_occipital_superior|20|220|60
2117|ctx-rh-G_occipit-temp_lat-Or_fusiform|60|20|140
2118|ctx-rh-G_occipit-temp_med-Lingual_part|220|180|140
2119|ctx-rh-G_occipit-temp_med-Parahippocampal_part|65|100|20
2120|ctx-rh-G_orbital|220|60|20
2121|ctx-rh-G_paracentral|60|100|60
2122|ctx-rh-G_parietal_inferior-Angular_part|20|60|220
2123|ctx-rh-G_parietal_inferior-Supramarginal_part|100|100|60
2124|ctx-rh-G_parietal_superior|220|180|220
2125|ctx-rh-G_postcentral|20|180|140
2126|ctx-rh-G_precentral|60|140|180
2127|ctx-rh-G_precuneus|25|20|140
2128|ctx-rh-G_rectus|20|60|100
2129|ctx-rh-G_subcallosal|60|220|20
2130|ctx-rh-G_subcentral|60|20|220
2131|ctx-rh-G_temporal_inferior|220|220|100
2132|ctx-rh-G_temporal_middle|180|60|60
2133|ctx-rh-G_temp_sup-G_temp_transv_and_interm_S|60|60|220
2134|ctx-rh-G_temp_sup-Lateral_aspect|220|60|220
2135|ctx-rh-G_temp_sup-Planum_polare|65|220|60
2136|ctx-rh-G_temp_sup-Planum_tempolare|25|140|20
2137|ctx-rh-G_and_S_transverse_frontopolar|13|0|250
2138|ctx-rh-Lat_Fissure-ant_sgt-ramus_horizontal|61|20|220
2139|ctx-rh-Lat_Fissure-ant_sgt-ramus_vertical|61|20|60
2140|ctx-rh-Lat_Fissure-post_sgt|61|60|100
2141|ctx-rh-Medial_wall|25|25|25
2142|ctx-rh-Pole_occipital|140|20|60
2143|ctx-rh-Pole_temporal|220|180|20
2144|ctx-rh-S_calcarine|63|180|180
2145|ctx-rh-S_central|221|20|10
2146|ctx-rh-S_central_insula|21|220|20
2148|ctx-rh-S_cingulate-Marginalis_part|221|20|100
2149|ctx-rh-S_circular_insula_anterior|221|60|140
2150|ctx-rh-S_circular_insula_inferior|221|20|220
2151|ctx-rh-S_circular_insula_superior|61|220|220
2152|ctx-rh-S_collateral_transverse_ant|100|200|200
2153|ctx-rh-S_collateral_transverse_post|10|200|200
2154|ctx-rh-S_frontal_inferior|221|220|20
2155|ctx-rh-S_frontal_middle|141|20|100
2156|ctx-rh-S_frontal_superior|61|220|100
2157|ctx-rh-S_frontomarginal|21|220|60
2158|ctx-rh-S_intermedius_primus-Jensen|141|60|20
2159|ctx-rh-S_intraparietal-and_Parietal_transverse|143|20|220
2160|ctx-rh-S_occipital_anterior|61|20|180
2161|ctx-rh-S_occipital_middle_and_Lunatus|101|60|220
2162|ctx-rh-S_occipital_superior_and_transversalis|21|20|140
2163|ctx-rh-S_occipito-temporal_lateral|221|140|20
2165|ctx-rh-S_orbital-H_shapped|101|20|20
2166|ctx-rh-S_orbital_lateral|221|100|20
2167|ctx-rh-S_orbital_medial-Or_olfactory|181|200|20
2168|ctx-rh-S_paracentral|21|180|140
2169|ctx-rh-S_parieto_occipital|101|100|180
2170|ctx-rh-S_pericallosal|181|220|20
2171|ctx-rh-S_postcentral|21|140|200
2172|ctx-rh-S_precentral-Inferior-part|21|20|240
2173|ctx-rh-S_precentral-Superior-part|21|20|200
2174|ctx-rh-S_subcentral_ant|61|180|60
2175|ctx-rh-S_subcentral_post|61|180|250
2176|ctx-rh-S_suborbital|21|20|60
2177|ctx-rh-S_subparietal|101|60|60
2178|ctx-rh-S_supracingulate|21|220|220
2179|ctx-rh-S_temporal_inferior|21|180|180
2180|ctx-rh-S_temporal_superior|223|220|60
2181|ctx-rh-S_temporal_transverse|221|60|60
2200|ctx-rh-G_cingulate-caudal_ACC|25|60|61
2201|ctx-rh-G_cingulate-rostral_ACC|25|90|60
2202|ctx-rh-G_cingulate-posterior|25|120|60
2205|ctx-rh-S_cingulate-caudal_ACC|25|150|60
2206|ctx-rh-S_cingulate-rostral_ACC|25|180|60
2207|ctx-rh-S_cingulate-posterior|25|210|60
2210|ctx-rh-S_pericallosal-caudal|25|150|90
2211|ctx-rh-S_pericallosal-rostral|25|180|90
2212|ctx-rh-S_pericallosal-posterior|25|210|90
2301|ctx-rh-frontal-lobe|25|100|40
2303|ctx-rh-cingulate-lobe|100|25|0
2304|ctx-rh-occipital-lobe|120|70|50
2305|ctx-rh-temporal-lobe|220|20|100
2306|ctx-rh-parietal-lobe|220|20|10
2307|ctx-rh-insula-lobe|255|192|32
3000|wm-lh-unknown|230|250|230
3001|wm-lh-bankssts|230|155|215
3002|wm-lh-caudalanteriorcingulate|130|155|95
3003|wm-lh-caudalmiddlefrontal|155|230|255
3004|wm-lh-corpuscallosum|135|185|205
3005|wm-lh-cuneus|35|235|155
3006|wm-lh-entorhinal|35|235|245
3007|wm-lh-fusiform|75|35|115
3008|wm-lh-inferiorparietal|35|195|35
3009|wm-lh-inferiortemporal|75|215|135
3010|wm-lh-isthmuscingulate|115|235|115
3011|wm-lh-lateraloccipital|235|225|115
3012|wm-lh-lateralorbitofrontal|220|180|205
3013|wm-lh-lingual|30|115|115
3014|wm-lh-medialorbitofrontal|55|220|180
3015|wm-lh-middletemporal|95|155|205
3016|wm-lh-parahippocampal|235|35|195
3017|wm-lh-paracentral|195|35|195
3018|wm-lh-parsopercularis|35|75|115
3019|wm-lh-parsorbitalis|235|155|205
3020|wm-lh-parstriangularis|35|195|235
3021|wm-lh-pericalcarine|135|155|195
3022|wm-lh-postcentral|35|235|235
3023|wm-lh-posteriorcingulate|35|75|35
3024|wm-lh-precentral|195|235|35
3025|wm-lh-precuneus|95|115|75
3026|wm-lh-rostralanteriorcingulate|175|235|115
3027|wm-lh-rostralmiddlefrontal|180|205|130
3028|wm-lh-superiorfrontal|235|35|95
3029|wm-lh-superiorparietal|235|75|115
3030|wm-lh-superiortemporal|115|35|35
3031|wm-lh-supramarginal|175|95|235
3032|wm-lh-frontalpole|155|255|155
3033|wm-lh-temporalpole|185|185|185
3034|wm-lh-transversetemporal|105|105|55
3035|wm-lh-insula|20|220|160
3100|wm-lh-Unknown|0|0|0
3101|wm-lh-Corpus_callosum|50|50|50
3102|wm-lh-G_and_S_Insula_ONLY_AVERAGE|180|20|30
3103|wm-lh-G_cingulate-Isthmus|60|25|25
3104|wm-lh-G_cingulate-Main_part|25|60|60
3105|wm-lh-G_cuneus|180|20|20
3106|wm-lh-G_frontal_inf-Opercular_part|220|20|100
3107|wm-lh-G_frontal_inf-Orbital_part|140|60|60
3108|wm-lh-G_frontal_inf-Triangular_part|180|220|140
3109|wm-lh-G_frontal_middle|140|100|180
3110|wm-lh-G_frontal_superior|180|20|140
3111|wm-lh-G_frontomarginal|140|20|140
3112|wm-lh-G_insular_long|21|10|10
3113|wm-lh-G_insular_short|225|140|140
3114|wm-lh-G_and_S_occipital_inferior|23|60|180
3115|wm-lh-G_occipital_middle|180|60|180
3116|wm-lh-G_occipital_superior|20|220|60
3117|wm-lh-G_occipit-temp_lat-Or_fusiform|60|20|140
3118|wm-lh-G_occipit-temp_med-Lingual_part|220|180|140
3119|wm-lh-G_occipit-temp_med-Parahippocampal_part|65|100|20
3120|wm-lh-G_orbital|220|60|20
3121|wm-lh-G_paracentral|60|100|60
3122|wm-lh-G_parietal_inferior-Angular_part|20|60|220
3123|wm-lh-G_parietal_inferior-Supramarginal_part|100|100|60
3124|wm-lh-G_parietal_superior|220|180|220
3125|wm-lh-G_postcentral|20|180|140
3126|wm-lh-G_precentral|60|140|180
3127|wm-lh-G_precuneus|25|20|140
3128|wm-lh-G_rectus|20|60|100
3129|wm-lh-G_subcallosal|60|220|20
3130|wm-lh-G_subcentral|60|20|220
3131|wm-lh-G_temporal_inferior|220|220|100
3132|wm-lh-G_temporal_middle|180|60|60
3133|wm-lh-G_temp_sup-G_temp_transv_and_interm_S|60|60|220
3134|wm-lh-G_temp_sup-Lateral_aspect|220|60|220
3135|wm-lh-G_temp_sup-Planum_polare|65|220|60
3136|wm-lh-G_temp_sup-Planum_tempolare|25|140|20
3137|wm-lh-G_and_S_transverse_frontopolar|13|0|250
3138|wm-lh-Lat_Fissure-ant_sgt-ramus_horizontal|61|20|220
3139|wm-lh-Lat_Fissure-ant_sgt-ramus_vertical|61|20|60
3140|wm-lh-Lat_Fissure-post_sgt|61|60|100
3141|wm-lh-Medial_wall|25|25|25
3142|wm-lh-Pole_occipital|140|20|60
3143|wm-lh-Pole_temporal|220|180|20
3144|wm-lh-S_calcarine|63|180|180
3145|wm-lh-S_central|221|20|10
3146|wm-lh-S_central_insula|21|220|20
3147|wm-lh-S_cingulate-Main_part_and_Intracingulate|183|100|20
3148|wm-lh-S_cingulate-Marginalis_part|221|20|100
3149|wm-lh-S_circular_insula_anterior|221|60|140
3150|wm-lh-S_circular_insula_inferior|221|20|220
3151|wm-lh-S_circular_insula_superior|61|220|220
3152|wm-lh-S_collateral_transverse_ant|100|200|200
3153|wm-lh-S_collateral_transverse_post|10|200|200
3154|wm-lh-S_frontal_inferior|221|220|20
3155|wm-lh-S_frontal_middle|141|20|100
3156|wm-lh-S_frontal_superior|61|220|100
3157|wm-lh-S_frontomarginal|21|220|60
3158|wm-lh-S_intermedius_primus-Jensen|141|60|20
3159|wm-lh-S_intraparietal-and_Parietal_transverse|143|20|220
3160|wm-lh-S_occipital_anterior|61|20|180
3161|wm-lh-S_occipital_middle_and_Lunatus|101|60|220
3162|wm-lh-S_occipital_superior_and_transversalis|21|20|140
3163|wm-lh-S_occipito-temporal_lateral|221|140|20
3164|wm-lh-S_occipito-temporal_medial_and_S_Lingual|141|100|220
3165|wm-lh-S_orbital-H_shapped|101|20|20
3166|wm-lh-S_orbital_lateral|221|100|20
3167|wm-lh-S_orbital_medial-Or_olfactory|181|200|20
3168|wm-lh-S_paracentral|21|180|140
3169|wm-lh-S_parieto_occipital|101|100|180
3170|wm-lh-S_pericallosal|181|220|20
3171|wm-lh-S_postcentral|21|140|200
3172|wm-lh-S_precentral-Inferior-part|21|20|240
3173|wm-lh-S_precentral-Superior-part|21|20|200
3174|wm-lh-S_subcentral_ant|61|180|60
3175|wm-lh-S_subcentral_post|61|180|250
3176|wm-lh-S_suborbital|21|20|60
3177|wm-lh-S_subparietal|101|60|60
3178|wm-lh-S_supracingulate|21|220|220
3179|wm-lh-S_temporal_inferior|21|180|180
3180|wm-lh-S_temporal_superior|223|220|60
3181|wm-lh-S_temporal_transverse|221|60|60
3201|wm-lh-frontal-lobe|235|35|95
3203|wm-lh-cingulate-lobe|35|75|35
3204|wm-lh-occipital-lobe|135|155|195
3205|wm-lh-temporal-lobe|115|35|35
3206|wm-lh-parietal-lobe|35|195|35
3207|wm-lh-insula-lobe|20|220|160
3301|wm-lh-gyrus-ambiens|245|50|28
4000|wm-rh-unknown|230|250|230
4001|wm-rh-bankssts|230|155|215
4002|wm-rh-caudalanteriorcingulate|130|155|95
4003|wm-rh-caudalmiddlefrontal|155|230|255
4004|wm-rh-corpuscallosum|135|185|205
4005|wm-rh-cuneus|35|235|155
4006|wm-rh-entorhinal|35|235|245
4007|wm-rh-fusiform|75|35|115
4008|wm-rh-inferiorparietal|35|195|35
4009|wm-rh-inferiortemporal|75|215|135
4010|wm-rh-isthmuscingulate|115|235|115
4011|wm-rh-lateraloccipital|235|225|115
4012|wm-rh-lateralorbitofrontal|220|180|205
4013|wm-rh-lingual|30|115|115
4014|wm-rh-medialorbitofrontal|55|220|180
4015|wm-rh-middletemporal|95|155|205
4016|wm-rh-parahippocampal|235|35|195
4017|wm-rh-paracentral|195|35|195
4018|wm-rh-parsopercularis|35|75|115
4019|wm-rh-parsorbitalis|235|155|205
4020|wm-rh-parstriangularis|35|195|235
4021|wm-rh-pericalcarine|135|155|195
4022|wm-rh-postcentral|35|235|235
4023|wm-rh-posteriorcingulate|35|75|35
4024|wm-rh-precentral|195|235|35
4025|wm-rh-precuneus|95|115|75
4026|wm-rh-rostralanteriorcingulate|175|235|115
4027|wm-rh-rostralmiddlefrontal|180|205|130
4028|wm-rh-superiorfrontal|235|35|95
4029|wm-rh-superiorparietal|235|75|115
4030|wm-rh-superiortemporal|115|35|35
4031|wm-rh-supramarginal|175|95|235
4032|wm-rh-frontalpole|155|255|155
4033|wm-rh-temporalpole|185|185|185
4034|wm-rh-transversetemporal|105|105|55
4035|wm-rh-insula|20|220|160
4100|wm-rh-Unknown|0|0|0
4101|wm-rh-Corpus_callosum|50|50|50
4102|wm-rh-G_and_S_Insula_ONLY_AVERAGE|180|20|30
4103|wm-rh-G_cingulate-Isthmus|60|25|25
4104|wm-rh-G_cingulate-Main_part|25|60|60
4105|wm-rh-G_cuneus|180|20|20
4106|wm-rh-G_frontal_inf-Opercular_part|220|20|100
4107|wm-rh-G_frontal_inf-Orbital_part|140|60|60
4108|wm-rh-G_frontal_inf-Triangular_part|180|220|140
4109|wm-rh-G_frontal_middle|140|100|180
4110|wm-rh-G_frontal_superior|180|20|140
4111|wm-rh-G_frontomarginal|140|20|140
4112|wm-rh-G_insular_long|21|10|10
4113|wm-rh-G_insular_short|225|140|140
4114|wm-rh-G_and_S_occipital_inferior|23|60|180
4115|wm-rh-G_occipital_middle|180|60|180
4116|wm-rh-G_occipital_superior|20|220|60
4117|wm-rh-G_occipit-temp_lat-Or_fusiform|60|20|140
4118|wm-rh-G_occipit-temp_med-Lingual_part|220|180|140
4119|wm-rh-G_occipit-temp_med-Parahippocampal_part|65|100|20
4120|wm-rh-G_orbital|220|60|20
4121|wm-rh-G_paracentral|60|100|60
4122|wm-rh-G_parietal_inferior-Angular_part|20|60|220
4123|wm-rh-G_parietal_inferior-Supramarginal_part|100|100|60
4124|wm-rh-G_parietal_superior|220|180|220
4125|wm-rh-G_postcentral|20|180|140
4126|wm-rh-G_precentral|60|140|180
4127|wm-rh-G_precuneus|25|20|140
4128|wm-rh-G_rectus|20|60|100
4129|wm-rh-G_subcallosal|60|220|20
4130|wm-rh-G_subcentral|60|20|220
4131|wm-rh-G_temporal_inferior|220|220|100
4132|wm-rh-G_temporal_middle|180|60|60
4133|wm-rh-G_temp_sup-G_temp_transv_and_interm_S|60|60|220
4134|wm-rh-G_temp_sup-Lateral_aspect|220|60|220
4135|wm-rh-G_temp_sup-Planum_polare|65|220|60
4136|wm-rh-G_temp_sup-Planum_tempolare|25|140|20
4137|wm-rh-G_and_S_transverse_frontopolar|13|0|250
4138|wm-rh-Lat_Fissure-ant_sgt-ramus_horizontal|61|20|220
4139|wm-rh-Lat_Fissure-ant_sgt-ramus_vertical|61|20|60
4140|wm-rh-Lat_Fissure-post_sgt|61|60|100
4141|wm-rh-Medial_wall|25|25|25
4142|wm-rh-Pole_occipital|140|20|60
4143|wm-rh-Pole_temporal|220|180|20
4144|wm-rh-S_calcarine|63|180|180
4145|wm-rh-S_central|221|20|10
4146|wm-rh-S_central_insula|21|220|20
4147|wm-rh-S_cingulate-Main_part_and_Intracingulate|183|100|20
4148|wm-rh-S_cingulate-Marginalis_part|221|20|100
4149|wm-rh-S_circular_insula_anterior|221|60|140
4150|wm-rh-S_circular_insula_inferior|221|20|220
4151|wm-rh-S_circular_insula_superior|61|220|220
4152|wm-rh-S_collateral_transverse_ant|100|200|200
4153|wm-rh-S_collateral_transverse_post|10|200|200
4154|wm-rh-S_frontal_inferior|221|220|20
4155|wm-rh-S_frontal_middle|141|20|100
4156|wm-rh-S_frontal_superior|61|220|100
4157|wm-rh-S_frontomarginal|21|220|60
4158|wm-rh-S_intermedius_primus-Jensen|141|60|20
4159|wm-rh-S_intraparietal-and_Parietal_transverse|143|20|220
4160|wm-rh-S_occipital_anterior|61|20|180
4161|wm-rh-S_occipital_middle_and_Lunatus|101|60|220
4162|wm-rh-S_occipital_superior_and_transversalis|21|20|140
4163|wm-rh-S_occipito-temporal_lateral|221|140|20
4164|wm-rh-S_occipito-temporal_medial_and_S_Lingual|141|100|220
4165|wm-rh-S_orbital-H_shapped|101|20|20
4166|wm-rh-S_orbital_lateral|221|100|20
4167|wm-rh-S_orbital_medial-Or_olfactory|181|200|20
4168|wm-rh-S_paracentral|21|180|140
4169|wm-rh-S_parieto_occipital|101|100|180
4170|wm-rh-S_pericallosal|181|220|20
4171|wm-rh-S_postcentral|21|140|200
4172|wm-rh-S_precentral-Inferior-part|21|20|240
4173|wm-rh-S_precentral-Superior-part|21|20|200
4174|wm-rh-S_subcentral_ant|61|180|60
4175|wm-rh-S_subcentral_post|61|180|250
4176|wm-rh-S_suborbital|21|20|60
4177|wm-rh-S_subparietal|101|60|60
4178|wm-rh-S_supracingulate|21|220|220
4179|wm-rh-S_temporal_inferior|21|180|180
4180|wm-rh-S_temporal_superior|223|220|60
4181|wm-rh-S_temporal_transverse|221|60|60
4201|wm-rh-frontal-lobe|235|35|95
4203|wm-rh-cingulate-lobe|35|75|35
4204|wm-rh-occipital-lobe|135|155|195
4205|wm-rh-temporal-lobe|115|35|35
4206|wm-rh-parietal-lobe|35|195|35
4207|wm-rh-insula-lobe|20|220|160
4301|wm-rh-gyrus-ambiens|245|50|128
`.trim();

const parseLut = (): Record<number, FsLutEntry> => {
  const table: Record<number, FsLutEntry> = {};
  for (const line of FS_LUT_RAW.split('\n')) {
    const [idStr, name, r, g, b] = line.split('|');
    if (!name || !r) continue;
    table[Number(idStr)] = { name, rgb: [Number(r), Number(g), Number(b)] };
  }
  return table;
}

export const FREESURFER_LUT: Record<number, FsLutEntry> = parseLut();

// Deterministic fallback color for ids missing from the LUT.
const FALLBACK_RGB = (id: number): [number, number, number] => {
  const hue = (id * 0.61803398875) % 1;
  const sat = 0.55;
  const light = 0.6;
  const k = (n: number) => (n + hue * 12) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n: number) => Math.round(255 * (light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return [f(0), f(8), f(4)];
}

// ──────────────────────────────────────────────────────────────────────
// Pretty FreeSurfer label name formatter
// ──────────────────────────────────────────────────────────────────────
const ANATOMY_WORDS = new Set([
  'pars', 'opercularis', 'orbitalis', 'triangularis', 'caudal', 'rostral',
  'anterior', 'posterior', 'middle', 'medial', 'lateral', 'superior', 'inferior',
  'transverse', 'frontal', 'parietal', 'temporal', 'occipital', 'pole', 'cingulate',
  'isthmus', 'corpus', 'callosum', 'peri', 'calcarine', 'para', 'hippocampal',
  'frontopolar', 'orbito', 'fronto', 'orbital', 'insular', 'temporal', 'occipital',
  'parietal', 'frontal', 'cinguli', 'marginalis', 'intraparietal', 'precentral',
  'postcentral', 'precuneus', 'supramarginal', 'paracentral', 'parahippocampal',
  'entorhinal', 'fusiform', 'lingual', 'cuneus', 'insula', 'fimbria', 'subiculum',
  'presubiculum', 'parasubiculum', 'perforant', 'pathway', 'molecular', 'layer',
  'dg', 'hp', 'ca1', 'ca2', 'ca3', 'ca4', 'body', 'head', 'tail', 'vermis', 'nodulus',
  'floculus', 'fornix', 'amygdala', 'caudate', 'putamen', 'pallidum', 'thalamus',
  'hypothalamus', 'ventral', 'dc', 'accumbens', 'area', 'claustrum', 'operculum',
  'brainstem', 'pons', 'medulla', 'midbrain', 'cerebellum', 'cortex', 'white', 'matter',
  'exterior', 'interior', 'ventricle', 'lateral', 'third', 'fourth', 'fifth',
  'choroid', 'plexus', 'aqueduct', 'stria', 'terminalis', 'lamina', 'terminalis',
  'septum', 'pellucidum', 'fornix', 'commissure', 'anterior', 'posterior', 'hippocampal',
  'fissure', 'gyrus', 'sulcus', 'calcarine', 'central', 'circular', 'collateral',
  'occipital', 'temporal', 'frontal', 'parietal', 'orbital', 'subcentral', 'supracingulate',
  'intermedius', 'primus', 'jensen', 'intraparietal', 'parieto', 'occipital',
  'pericallosal', 'subcallosal', 'subparietal', 'suborbital', 'pericallosal',
  'marginalis', 'caudal', 'rostral', 'anterior', 'posterior', 'superior', 'inferior',
  'banks', 'sts', 'vent', 'lat', 'inf', 'sup', 'ant', 'pos', 'med', 'wm', 'ctx',
  'g', 's', 'and', 'or', 'lat', 'inf', 'sup', 'ant', 'pos', 'med', 'vent', 'acc',
  'cc', 'dc', 'gc', 'ml', 'dg', 'hp', 'ca', 'sub', 'int', 'hyp', 'crowns', 'crown',
  'non', 'int', 'intensity', 'abnormality', 'future', 'wmsa', 'undetermined', 'vessel',
  'lesion', 'hypointensities', 'hypointensity', 'white', 'matter', 'gray', 'dysplasia',
  'f3orb', 'aog', 'pog', 'morg', 'log', 'sog', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6',
  'f7', 'f8', 'f9', 'f10', 'f11', 'f12'
]);

const FIXUPS: Record<string, string> = {
  bankssts: 'Banks STS',
  sts: 'STS',
  vent: 'Ventricle',
  lat: 'Lateral',
  inf: 'Inferior',
  sup: 'Superior',
  ant: 'Anterior',
  pos: 'Posterior',
  med: 'Medial',
  g: 'Gyrus',
  s: 'Sulcus',
  and: '&',
  or: 'Or',
  wm: 'WM',
  ctx: 'Ctx',
  cc: 'CC',
  dc: 'DC',
  gc: 'GC',
  ml: 'ML',
  dg: 'DG',
  hp: 'HP',
  ca1: 'CA1',
  ca2: 'CA2',
  ca3: 'CA3',
  ca4: 'CA4',
  sub: 'Sub',
  int: 'Int',
  hyp: 'Hyp',
  crowns: 'Crowns',
  crown: 'Crown',
  non: 'Non',
  acc: 'Acc',
  f3orb: 'F3orb',
  aog: 'AOG',
  pog: 'POG',
  morg: 'MORG',
  log: 'LOG',
  sog: 'SOG',
};

const segmentConcatenated = (token: string): string[] | null => {
  const lower = token.toLowerCase();
  const memo = new Map<number, string[] | null>();
  const solve = (start: number): string[] | null => {
    if (start === token.length) return [];
    const cached = memo.get(start);
    if (cached !== undefined) return cached;
    for (let end = token.length; end > start; end--) {
      const piece = lower.slice(start, end);
      if (!ANATOMY_WORDS.has(piece)) continue;
      const tail = solve(end);
      if (tail) { const res = [piece, ...tail]; memo.set(start, res); return res; }
    }
    memo.set(start, null);
    return null;
  };
  return solve(0);
};

export const formatFsLabelName = (raw: string): string => {
  let rest = raw;
  let side = '';
  let tissue = '';

  const ctxWm = rest.match(/^(ctx|wm)-(lh|rh)-(.*)$/i);
  if (ctxWm) {
    tissue = ctxWm[1].toLowerCase() === 'wm' ? 'WM ' : '';
    side = ctxWm[2].toLowerCase() === 'lh' ? 'L ' : 'R ';
    rest = ctxWm[3];
  } else {
    const leftRight = rest.match(/^(left|right)[- ](.*)$/i);
    if (leftRight) {
      side = leftRight[1].toLowerCase() === 'left' ? 'L ' : 'R ';
      rest = leftRight[2];
    }
  }

  const words = rest
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .flatMap(tok => {
      const seg = segmentConcatenated(tok);
      if (seg) return seg;
      return [tok];
    })
    .map(tok => {
      const l = tok.toLowerCase();
      if (FIXUPS[l]) return FIXUPS[l];
      if (/^[A-Z0-9]+$/.test(tok)) return tok;
      return tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase();
    });

  return (side + tissue + words.join(' ')).trim();
};

export const getLabelInfo = (id: number): FsLutEntry =>
  FREESURFER_LUT[id] ?? { name: `Label ${id}`, rgb: FALLBACK_RGB(id) };
