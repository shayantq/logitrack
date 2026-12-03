from typing import Annotated, Any, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from app.core.epcis import CONTEXT

Step = Literal["packing", "shipping"]
MAX_EVENTS_PER_DOCUMENT = 100


class EventSummary(BaseModel):
    id: int
    step: Step
    sscc: str
    sample: bool
    package_id: int
    package_code: str
    order_id: int
    tracking_code: str
    warehouse_id: int | None
    warehouse_code: str | None
    shipment_id: int | None
    shipment_code: str | None
    event_time: AwareDatetime
    received_at: AwareDatetime | None
    capture_id: str | None


class EventPage(BaseModel):
    total: int
    items: list[EventSummary]


class EpcisBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    eventList: Annotated[list[dict[str, Any]], Field(min_length=1, max_length=MAX_EVENTS_PER_DOCUMENT)]


class EpcisDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")

    context: Annotated[list[Literal[CONTEXT]], Field(alias="@context", min_length=1, max_length=1)]
    type: Literal["EPCISDocument"]
    schemaVersion: Literal["2.0"]
    creationDate: AwareDatetime
    epcisBody: EpcisBody


class CaptureResult(BaseModel):
    received: int
    duplicates: int
