"""The Standard Industrial Classification of 1987: what a 4-digit code says about an industry, from the code alone.

The SEC still classes companies by it, with codes of its own added. Those are given only what the manual says too: a
blank check company (6770) is in major group 67, but 677 is no industry group.
"""

import re
from dataclasses import dataclass

# (letter, name, first and last major group)
DIVISIONS = [
    ("A", "Agriculture, Forestry, and Fishing", 1, 9),
    ("B", "Mining", 10, 14),
    ("C", "Construction", 15, 17),
    ("D", "Manufacturing", 20, 39),
    ("E", "Transportation, Communications, Electric, Gas, and Sanitary Services", 40, 49),
    ("F", "Wholesale Trade", 50, 51),
    ("G", "Retail Trade", 52, 59),
    ("H", "Finance, Insurance, and Real Estate", 60, 67),
    ("I", "Services", 70, 89),
    ("J", "Public Administration", 91, 97),
    ("K", "Nonclassifiable Establishments", 99, 99),
]

MAJOR_GROUPS = {
    "01": "Agricultural Production - Crops",
    "02": "Agricultural Production - Livestock and Animal Specialties",
    "07": "Agricultural Services",
    "08": "Forestry",
    "09": "Fishing, Hunting, and Trapping",
    "10": "Metal Mining",
    "12": "Coal Mining",
    "13": "Oil and Gas Extraction",
    "14": "Mining and Quarrying of Nonmetallic Minerals, Except Fuels",
    "15": "Building Construction - General Contractors and Operative Builders",
    "16": "Heavy Construction Other Than Building Construction - Contractors",
    "17": "Construction - Special Trade Contractors",
    "20": "Food and Kindred Products",
    "21": "Tobacco Products",
    "22": "Textile Mill Products",
    "23": "Apparel and Other Finished Products Made From Fabrics and Similar Materials",
    "24": "Lumber and Wood Products, Except Furniture",
    "25": "Furniture and Fixtures",
    "26": "Paper and Allied Products",
    "27": "Printing, Publishing, and Allied Industries",
    "28": "Chemicals and Allied Products",
    "29": "Petroleum Refining and Related Industries",
    "30": "Rubber and Miscellaneous Plastics Products",
    "31": "Leather and Leather Products",
    "32": "Stone, Clay, Glass, and Concrete Products",
    "33": "Primary Metal Industries",
    "34": "Fabricated Metal Products, Except Machinery and Transportation Equipment",
    "35": "Industrial and Commercial Machinery and Computer Equipment",
    "36": "Electronic and Other Electrical Equipment and Components, Except Computer Equipment",
    "37": "Transportation Equipment",
    "38": "Measuring, Analyzing, and Controlling Instruments; Photographic, Medical and Optical Goods; "
    "Watches and Clocks",
    "39": "Miscellaneous Manufacturing Industries",
    "40": "Railroad Transportation",
    "41": "Local and Suburban Transit and Interurban Highway Passenger Transportation",
    "42": "Motor Freight Transportation and Warehousing",
    "43": "United States Postal Service",
    "44": "Water Transportation",
    "45": "Transportation by Air",
    "46": "Pipelines, Except Natural Gas",
    "47": "Transportation Services",
    "48": "Communications",
    "49": "Electric, Gas, and Sanitary Services",
    "50": "Wholesale Trade - Durable Goods",
    "51": "Wholesale Trade - Nondurable Goods",
    "52": "Building Materials, Hardware, Garden Supply, and Mobile Home Dealers",
    "53": "General Merchandise Stores",
    "54": "Food Stores",
    "55": "Automotive Dealers and Gasoline Service Stations",
    "56": "Apparel and Accessory Stores",
    "57": "Home Furniture, Furnishings, and Equipment Stores",
    "58": "Eating and Drinking Places",
    "59": "Miscellaneous Retail",
    "60": "Depository Institutions",
    "61": "Nondepository Credit Institutions",
    "62": "Security and Commodity Brokers, Dealers, Exchanges, and Services",
    "63": "Insurance Carriers",
    "64": "Insurance Agents, Brokers, and Service",
    "65": "Real Estate",
    "67": "Holding and Other Investment Offices",
    "70": "Hotels, Rooming Houses, Camps, and Other Lodging Places",
    "72": "Personal Services",
    "73": "Business Services",
    "75": "Automotive Repair, Services, and Parking",
    "76": "Miscellaneous Repair Services",
    "78": "Motion Pictures",
    "79": "Amusement and Recreation Services",
    "80": "Health Services",
    "81": "Legal Services",
    "82": "Educational Services",
    "83": "Social Services",
    "84": "Museums, Art Galleries, and Botanical and Zoological Gardens",
    "86": "Membership Organizations",
    "87": "Engineering, Accounting, Research, Management, and Related Services",
    "88": "Private Households",
    "89": "Miscellaneous Services",
    "91": "Executive, Legislative, and General Government, Except Finance",
    "92": "Justice, Public Order, and Safety",
    "93": "Public Finance, Taxation, and Monetary Policy",
    "94": "Administration of Human Resource Programs",
    "95": "Administration of Environmental Quality and Housing Programs",
    "96": "Administration of Economic Programs",
    "97": "National Security and International Affairs",
    "99": "Nonclassifiable Establishments",
}

# The SEC's codes for depositary receipts and foreign governments only look like private households.
_NO_INDUSTRY = frozenset({"8880", "8888"})
# First digits of the SEC's own codes (cogeneration, finance lessors, asset-backed securities, finance services, blank
# checks) that the manual has no industry group for.
_NO_GROUP = frozenset({"499", "617", "618", "619", "677"})


@dataclass(frozen=True)
class Industry:
    """``major_group`` is 2 digits, ``industry_group`` 3. None: the manual does not say."""

    division: str | None = None
    division_name: str | None = None
    major_group: str | None = None
    major_group_name: str | None = None
    industry_group: str | None = None


def industry(code: str) -> Industry:
    """What a 4-digit code stands for. One that ends in 00 names a whole major group, so it has no industry group.
    The 3 digits of any other code are taken for an industry group, except the SEC's own that are known not to be."""
    if not re.fullmatch("[0-9]{4}", code) or code in _NO_INDUSTRY:
        return Industry()
    major = code[:2]
    letter, name = next(((d, n) for d, n, low, high in DIVISIONS if low <= int(major) <= high), (None, None))
    if major not in MAJOR_GROUPS:
        return Industry(letter, name)
    group = None if code[2] == "0" or code[:3] in _NO_GROUP else code[:3]
    return Industry(letter, name, major, MAJOR_GROUPS[major], group)
